import { createHash, createHmac, randomUUID } from 'node:crypto'

import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { openHandoff, delegationCheckLayer } from '#features/external/service'
import { reviewProposal } from '#features/proposals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { ExternalAuthority, parseExternalConfig, scopes } from '#infra/external-keycloak'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub, hatchetLayerStub } from '#testing/stubs/index'
import { seedDatabase, SEED_IDS } from '@verluma/db/seed'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { externalPlugin } from './external.plugin.ts'

const env = {
  NODE_ENV: 'production',
  APP_PUBLIC_URL: 'https://api.example.test',
  ADMIN_ORIGIN: 'https://admin.example.test',
} as const
const settings = {
  EXTERNAL_ENABLED: 'true',
  EXTERNAL_ISSUER: 'https://issuer.example.test/realms/pilot',
  EXTERNAL_HOST_CLIENT: 'host',
  EXTERNAL_RESOURCE_CLIENT: 'resource',
  EXTERNAL_RESOURCE_SECRET: randomUUID(),
}
const config = parseExternalConfig(env, settings)!
const url = '/api/admin/mcp'
const draft = { code: 'p3_order', name: '订单状态' }
const sid = '9f32e257-e0a9-0519-7f29-195ee1190a8b'
const host = {
  id: randomUUID(),
  clientId: 'host',
  enabled: true,
  consentRequired: true,
  serviceAccountsEnabled: false,
  standardFlowEnabled: true,
  directAccessGrantsEnabled: false,
}

function grant(now: number) {
  const state = {
    access: {
      typ: 'Bearer',
      active: true,
      iss: config.issuer,
      client_id: 'host',
      sub: String(SEED_IDS.userSuperAdmin),
      sid,
      aud: config.resource,
      exp: now + 60,
      iat: now,
      scope: scopes.join(' '),
    },
    consent: { createdDate: 1, clientId: 'host', grantedClientScopes: [...scopes] },
    client: { ...host },
    active: true,
  }
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const { sub } = state.access
    const target = new URL(path)
    if (target.origin !== 'https://issuer.example.test') {
      throw new Error('禁止外部请求')
    }
    if (path.endsWith('/token/introspect')) {
      expect((init.body as URLSearchParams).get('token')).toBe('delegated')
      return Response.json(state.access)
    }
    if (path.endsWith('/token')) {
      return Response.json({ access_token: 'observer' })
    }
    expect(init.headers).toEqual({ authorization: 'Bearer observer' })
    if (path.endsWith('/clients?clientId=host')) {
      return Response.json([state.client])
    }
    if (path.endsWith('/users/' + sub)) {
      return Response.json({ enabled: true, id: sub })
    }
    if (path.endsWith('/sessions')) {
      return Response.json(
        state.active ? [{ id: sid, userId: sub, clients: { [host.id]: 'host' } }] : [],
      )
    }
    if (path.endsWith('/consents')) {
      return Response.json([state.consent])
    }
    throw new Error('未知授权请求')
  })
  return state
}

function read(body: string) {
  const line = body.split('\n').find((s) => s.startsWith('data:'))
  return JSON.parse(line ? line.slice(5) : body).result
}

describe('管理端 MCP 独立委托', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(() => harness.close())
  afterEach(() => vi.unstubAllGlobals())

  async function setup() {
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        harness.dbLayer,
        AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
        AuthzService.layer,
        redisLayerStub(),
        Layer.succeed(ModuleRegistry, moduleRegistry),
        SessionStoreService.layer,
        hatchetLayerStub(),
        delegationCheckLayer.pipe(Layer.provideMerge(Layer.succeed(ExternalAuthority, config))),
      ),
    )
    const app = Fastify()
    await app.register(externalPlugin, { baseContext: await runtime.context() })
    const now = Math.floor((await runtime.runPromise(Clock.currentTimeMillis)) / 1000)
    const state = grant(now)
    const request = (method: string, params: unknown = {}) =>
      app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer delegated' },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      })
    const call = (name: string, args: unknown) => request('tools/call', { name, arguments: args })
    const open = async (ref: string, id: string = SEED_IDS.userSuperAdmin) => {
      const actor = await runtime.runPromise(loadPrincipalFromDb(id, true))
      if (!actor) {
        throw new Error('缺少夹具')
      }
      return runtime.runPromise(
        openHandoff(ref).pipe(
          Effect.provideService(CurrentActor, actor),
          Effect.provideService(CurrentRequestContext, {
            user: actor,
            traceId: randomUUID(),
            sessionId: 'session',
            authMode: 'cookie',
            ipAddress: null,
            userAgent: null,
          }),
        ),
      )
    }
    const close = async () => {
      await app.close()
      await runtime.dispose()
    }
    return { app, runtime, state, now, request, call, open, close }
  }

  it('P4 宿主只提案，令牌过期不撤销委托，撤销同意后未决操作不可执行', async () => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
    const { runtime, state, call, request, now, close } = await setup()
    const code = 'external_p4'
    const input = { code, label: '正常', value: 'normal', key: randomUUID() }
    const subject = state.access.sub
    const actor = await runtime.runPromise(loadPrincipalFromDb(subject, true))
    const sessionId = randomUUID()
    const inspect = (id: string, decision?: { version: number; digest: string }) =>
      runtime.runPromise(
        reviewProposal(
          id,
          decision
            ? {
                id,
                version: decision.version,
                digest: decision.digest,
                decision: { action: 'confirm' },
              }
            : undefined,
        ).pipe(
          Effect.provideService(CurrentActor, actor!),
          Effect.provideService(CurrentRequestContext, {
            authMode: 'cookie',
            sessionId,
            user: actor,
            traceId: randomUUID(),
            ipAddress: null,
            userAgent: null,
          }),
        ),
      )
    const handoff = async (args: typeof input) => {
      const response = read((await call('proposeDictItem', args)).body)
      const result = JSON.parse(response.content[0].text)
      expect(result).toEqual({
        state: 'pending',
        link: expect.stringMatching(
          /^https:\/\/admin\.example\.test\/system\/dicts#proposal=[\da-f-]+$/,
        ),
      })
      return result.link.split('=')[1] as string
    }
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* (yield* SessionStoreService).seedSession({
            id: sessionId,
            token: randomUUID(),
            userId: subject,
            expiresAt: (yield* currentInstant).add({ hours: 1 }),
          })
        }),
      )
      await harness.pg.query("INSERT INTO dict_types(name,code) VALUES ('受控测试',$1)", [code])
      state.access.scope = 'dict:read dict:draft'
      expect((await call('proposeDictItem', input)).statusCode).toBe(400)
      state.access.scope = 'dict:read dict:propose'
      const id = await handoff(input)
      expect(await handoff(input)).toBe(id)
      expect(read((await call('proposeDictItem', { ...input, value: 'other' })).body).isError).toBe(
        true,
      )
      expect((await call('confirm', { id })).statusCode).toBe(400)
      expect((await call('proposeDictItem', { ...input, action: 'confirm' })).statusCode).toBe(400)
      const second = await handoff({ ...input, key: randomUUID(), value: 'later' })
      const card = await inspect(id)
      const pending = await inspect(second)
      expect(card).toMatchObject({ source: 'external', client: 'host', state: 'pending' })
      const values = async () =>
        (
          await harness.pg.query(
            'SELECT i.id,i.value FROM dict_items i JOIN dict_types t ON t.id=i.dict_type_id WHERE t.code=$1',
            [code],
          )
        ).rows
      expect(await values()).toEqual([])
      state.access.exp = now - 1
      expect((await request('tools/list')).statusCode).toBe(401)
      const result = await inspect(id, card)
      expect(result.state).toBe('confirmed')
      expect(await inspect(id, card)).toEqual(result)
      state.consent.grantedClientScopes = ['dict:read']
      // 外部撤权不能被管理台误判为本人的 Cookie 会话过期。
      await expect(inspect(second)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(inspect(second, pending)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(await values()).toEqual([
        { id: result.result?.kind === 'item' ? result.result.id : null, value: 'normal' },
      ])
    } finally {
      vi.unstubAllEnvs()
      await close()
    }
  })

  it('默认无管理端路由，配置缺项或生产 HTTP 均拒绝启用', async () => {
    expect(parseExternalConfig(env, {})).toBeNull()
    expect(() => parseExternalConfig(env, { EXTERNAL_ENABLED: 'true' })).toThrow(/配置无效/)
    expect(() =>
      parseExternalConfig({ ...env, APP_PUBLIC_URL: 'http://localhost' }, settings),
    ).toThrow(/HTTPS/)
    const app = Fastify()
    await app.register(externalPlugin, { baseContext: Context.empty() })
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(404)
    await app.close()
  })
  it('令牌用途、受众、时效、客户端及当前账号均必须有效', async () => {
    const { app, state, now, request, close } = await setup()
    try {
      const challenge = await app.inject({ method: 'POST', url, headers: { cookie: 'session' } })
      expect(challenge.statusCode).toBe(401)
      expect(challenge.headers['www-authenticate']).toContain(
        '/.well-known/oauth-protected-resource/api/admin/mcp',
      )
      expect(
        (await app.inject({ method: 'POST', url, headers: { origin: 'https://untrusted.test' } }))
          .statusCode,
      ).toBe(403)
      const original = { ...state.access }
      const reject = async (patch: Partial<typeof original>, status = 401) => {
        state.access = { ...original, ...patch }
        expect((await request('tools/list')).statusCode).toBe(status)
      }
      await reject({ aud: 'https://other.test' })
      await reject({ iss: 'https://other.test' })
      await reject({ client_id: 'other' })
      await reject({ typ: 'Refresh' })
      await reject({ exp: now })
      await reject({ active: false })
      await reject({ sub: '' })
      state.client.serviceAccountsEnabled = true
      await reject({})
      state.client.serviceAccountsEnabled = false
      await reject({ scope: 'dict:draft' }, 403)
      state.client.enabled = false
      await reject({})
      state.client.enabled = true
      await harness.pg.query('UPDATE "user" SET status=\'disabled\' WHERE id=$1', [original.sub])
      await reject({}, 403)
    } finally {
      await harness.pg.query('UPDATE "user" SET status=\'active\' WHERE id=$1', [
        SEED_IDS.userSuperAdmin,
      ])
      await close()
    }
  })

  it('工具目录、直接调用、字段投影、分页和业务权限同步收窄', async () => {
    const { request, call, state, close } = await setup()
    try {
      const list = await request('tools/list')
      expect(list.statusCode).toBe(200)
      expect(list.body).toContain('dict-handoff')
      expect(list.body).not.toContain('拿到完整编码后')
      expect((await call('readBusinessSkill', { name: 'dict-handoff' })).body).toContain(
        '拿到完整编码后',
      )
      const health = await call('checkDictHealth', { code: 'record_status' })
      expect(JSON.parse(read(health.body).content[0].text)).toEqual({
        status: 'active',
        available: 2,
      })
      expect(
        (await call('checkDictHealth', { code: 'record_status', extra: true })).statusCode,
      ).toBe(400)
      const result = await call('findDictTypeByCode', { code: 'record_status' })
      expect(Object.keys(JSON.parse(read(result.body).content[0].text).record).sort()).toEqual([
        'code',
        'id',
        'name',
        'status',
      ])
      expect((await call('queryDictTypes', { pageSize: 21 })).statusCode).toBe(400)
      expect((await call('prepareDictDraft', { ...draft, isPublic: true })).statusCode).toBe(400)
      expect((await call('dicts_create', draft)).statusCode).toBe(400)
      state.access.scope = 'dict:read'
      const reduced = await request('tools/list')
      expect(
        read(reduced.body)
          .tools.map((t: { name: string }) => t.name)
          .sort(),
      ).toEqual(['checkDictHealth', 'findDictTypeByCode', 'queryDictTypes'])
      expect((await call('prepareDictDraft', draft)).statusCode).toBe(400)
      expect((await call('readBusinessSkill', { name: 'dict-handoff' })).statusCode).toBe(400)
      state.access.scope = scopes.join(' ')
      state.access.sub = SEED_IDS.userMember
      expect((await request('tools/list')).body).not.toContain('prepareDictDraft')
      expect((await call('prepareDictDraft', draft)).statusCode).toBe(400)
    } finally {
      await close()
    }
  })

  it('同一令牌下撤销角色的写权限后旧草稿不可打开，撤销读权限后查询立即失效', async () => {
    const { state, call, open, close } = await setup()
    const member = SEED_IDS.userMember
    const role = SEED_IDS.roleMember
    state.access.sub = member
    try {
      await harness.pg.query(
        "UPDATE roles SET permissions=array_append(permissions,'dict:write') WHERE id=$1",
        [role],
      )
      const result = await call('prepareDictDraft', { code: 'role_scope_test', name: '权限测试' })
      const ref = JSON.parse(read(result.body).content[0].text).link.slice(-43)
      await harness.pg.query(
        "UPDATE roles SET permissions=array_remove(permissions,'dict:write') WHERE id=$1",
        [role],
      )
      await expect(open(ref, member)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect((await call('prepareDictDraft', draft)).statusCode).toBe(400)
      const before = await call('findDictTypeByCode', { code: 'record_status' })
      expect(before.statusCode).toBe(200)
      const page = JSON.parse(read(before.body).content[0].text).page.slice(-43)
      await harness.pg.query("UPDATE roles SET status='disabled' WHERE id=$1", [role])
      expect((await call('findDictTypeByCode', { code: 'record_status' })).statusCode).toBe(403)
      await expect(open(page, member)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(
        (await harness.pg.query("SELECT id FROM dict_types WHERE code='role_scope_test'")).rows,
      ).toEqual([])
    } finally {
      await harness.pg.query(
        "UPDATE roles SET status='active',permissions=array_remove(permissions,'dict:write') WHERE id=$1",
        [role],
      )
      await close()
    }
  })

  it('页面和详情分别复核，编码已被其他记录接替时不能打开旧目标', async () => {
    const { call, open, close } = await setup()
    try {
      const code = 'handoff_detail'
      const insert = () =>
        harness.pg.query("INSERT INTO dict_types (name,code) VALUES ('交接测试',$1) RETURNING id", [
          code,
        ])
      const { rows } = await insert()
      const result = await call('findDictTypeByCode', { code })
      const { detail, page } = JSON.parse(read(result.body).content[0].text)
      expect(await open(page.slice(-43))).toEqual({ kind: 'page' })
      const ref = detail.slice(-43)
      expect(await open(ref)).toMatchObject({ kind: 'detail', dict: rows[0] })
      await harness.pg.query('UPDATE dict_types SET deleted_at=now() WHERE code=$1', [code])
      await insert()
      await expect(open(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      await close()
    }
  })

  it('引用绑定委托与账号，令牌过期后仍可复核，撤权、过期、版本漂移和冲突均不预填', async () => {
    const { runtime, state, now, call, open, close } = await setup()
    try {
      const result = await call('prepareDictDraft', draft)
      const link = JSON.parse(read(result.body).content[0].text).link as string
      expect(link).toMatch(/^https:\/\/admin\.example\.test\/system\/dicts#handoff=[\w-]{43}$/)
      const ref = link.slice(-43)
      const redis = await runtime.runPromise(RedisService)
      const key = 'external:handoff:' + createHash('sha256').update(ref).digest('hex')
      const raw = (await runtime.runPromise(redis.get(key)))!
      expect(raw).not.toContain('delegated')
      const checkDenied = async () => expect(open(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(open(ref, SEED_IDS.userMember)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(open(ref.slice(1) + 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' })
      state.access.exp = now
      expect((await call('findDictTypeByCode', { code: draft.code })).statusCode).toBe(401)
      expect(await open(ref)).toEqual({ kind: 'draft', draft })
      expect(await open(ref)).toEqual({ kind: 'draft', draft })
      state.active = false
      await checkDenied()
      state.active = true
      state.consent.createdDate++
      await checkDenied()
      state.consent.createdDate--
      state.consent.grantedClientScopes = ['dict:read']
      await checkDenied()
      state.consent.grantedClientScopes = [...scopes]
      await runtime.runPromise(redis.set(key, raw.replace(draft.name, '篡改字段')))
      await checkDenied()
      const replace = async (patch: object) => {
        const payload = JSON.stringify({ ...JSON.parse(raw.slice(44)), ...patch })
        await runtime.runPromise(
          redis.set(
            key,
            createHmac('sha256', config.secret)
              .update('external:handoff:' + ref + '.')
              .update(payload)
              .digest('base64url') +
              '.' +
              payload,
          ),
        )
        await checkDenied()
      }
      await replace({ version: 2 })
      await replace({ page: '/system/users' })
      await replace({ target: { kind: 'draft', draft: { ...draft, status: 'active' } } })
      await replace({ expires: 1 })
      await runtime.runPromise(redis.set(key, raw))
      expect(
        (await harness.pg.query('SELECT id FROM dict_types WHERE code=$1', [draft.code])).rows,
      ).toEqual([])
      await harness.pg.query(
        "INSERT INTO dict_types (name,code,status) VALUES ($1,$2,'disabled')",
        [draft.name, draft.code],
      )
      expect(await open(ref)).toEqual({ kind: 'occupied' })
      state.access.exp = now + 300
      await call('prepareDictDraft', draft)
      const creations = await harness.pg.query(
        "SELECT after_snapshot->>'outcome' AS outcome, after_snapshot->>'callId' AS id FROM audit_logs WHERE action='external:access' AND after_snapshot->>'operation'='prepareDictDraft' AND after_snapshot->>'outcome' IN ('generated','occupied')",
      )
      expect(creations.rows).toContainEqual({
        outcome: 'generated',
        id: JSON.parse(raw.slice(44)).callId,
      })
      expect(creations.rows).toContainEqual({ outcome: 'occupied', id: expect.any(String) })
      const evidence = await harness.pg.query(
        "SELECT after_snapshot FROM audit_logs WHERE action='external:access' AND after_snapshot->>'operation'='open' AND after_snapshot->>'callId'=$1",
        [JSON.parse(raw.slice(44)).callId],
      )
      expect(evidence.rows).toHaveLength(3)
      expect(JSON.stringify(evidence.rows)).not.toContain(ref)
    } finally {
      await close()
    }
  })
})
