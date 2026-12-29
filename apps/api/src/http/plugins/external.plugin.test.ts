import { createHash, createHmac, randomUUID } from 'node:crypto'

import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify, { type LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { openHandoff } from '#features/external-dicts/service'
import { openHandoff as openNoticeHandoff } from '#features/external-notices/service'
import { delegationCheckLayer } from '#features/external/service'
import { noticeList } from '#features/notices/agent'
import { reviewProposal } from '#features/proposals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { ExternalAuthority } from '#infra/external-authority'
import { parseExternalConfig, scopes } from '#infra/external-config'
import { registerExternalClients } from '#infra/external-register'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { authLayerStub, redisLayerStub, hatchetLayerStub } from '#testing/stubs/index'
import { seedDatabase, SEED_IDS } from '@verluma/db/seed'

import { externalRegistrars } from '../../composition/external.gen.ts'
import { moduleRegistry } from '../../composition/modules.gen.ts'
import { externalPlugin } from './external.plugin.ts'

const env = {
  NODE_ENV: 'production',
  APP_PUBLIC_URL: 'https://api.example.test',
  ADMIN_ORIGIN: 'https://admin.example.test',
  BETTER_AUTH_URL: 'https://api.example.test',
  BETTER_AUTH_SECRET: randomUUID(),
} as const
const settings = {
  EXTERNAL_ENABLED: 'true',
  EXTERNAL_CLIENTS: JSON.stringify([
    {
      clientId: 'host',
      name: '外部终端',
      redirectUris: ['http://127.0.0.1:4200/callback'],
      scopes,
    },
  ]),
}
const config = parseExternalConfig(env, settings)!
const url = '/api/admin/mcp'
const accept = 'application/json, text/event-stream'
const draft = { code: 'p3_order', name: '订单状态' }

function read(body: string) {
  const line = body.split('\n').find((s) => s.startsWith('data:'))
  return JSON.parse(line ? line.slice(5) : body).result
}

function expectScope(response: LightMyRequestResponse, scope: string) {
  expect(response.statusCode).toBe(403)
  expect(response.headers['www-authenticate']).toContain(
    'error="insufficient_scope", scope="' + scope + '"',
  )
}

function expectUnknown(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(200)
  expect(response.headers['www-authenticate']).toBeUndefined()
  expect(response.json()).toEqual({
    jsonrpc: '2.0',
    id: 1,
    error: { code: -32602, message: '未找到工具。' },
  })
}

function expectInvalidInput(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(200)
  expect(read(response.body)).toEqual({
    isError: true,
    content: [{ type: 'text', text: '工具参数无效，请核对输入。' }],
  })
}

describe('管理端 MCP 独立委托', () => {
  let harness: PgliteTestHarness
  const notice = { id: randomUUID() }
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
    if (moduleAvailable('notices')) {
      await harness.pg.query(
        "INSERT INTO notices(id,title,content,publisher_id) VALUES ($1,'内部公告标题','内部公告正文',$2)",
        [notice.id, SEED_IDS.userSuperAdmin],
      )
    }
  })
  afterAll(() => harness.close())

  async function setup(authority = config) {
    const now = Math.floor((await Effect.runPromise(Clock.currentTimeMillis)) / 1000)
    const state = {
      access: {
        iss: config.issuer,
        client_id: 'host',
        sub: String(SEED_IDS.userSuperAdmin),
        sid: randomUUID() as string,
        consent_id: randomUUID() as string,
        aud: config.resource,
        exp: now + 60,
        iat: now,
        scope: scopes.join(' '),
      },
    }
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        harness.dbLayer,
        authLayerStub({
          verifyMcpToken: async (token) => (token === 'delegated' ? state.access : null),
        }),
        AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
        AuthzService.layer,
        redisLayerStub(),
        Layer.succeed(ModuleRegistry, moduleRegistry),
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
        hatchetLayerStub(),
        delegationCheckLayer.pipe(Layer.provideMerge(Layer.succeed(ExternalAuthority, authority))),
      ),
    )
    const app = Fastify()
    await app.register(externalPlugin, { baseContext: await runtime.context() })
    await runtime.runPromise(registerExternalClients(await runtime.runPromise(DbService), config))
    const asUser = async (userId: string) => {
      const sid = randomUUID()
      const consent_id = randomUUID()
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* (yield* SessionStoreService).seedSession({
            id: sid,
            token: randomUUID(),
            userId,
            expiresAt: (yield* currentInstant).add({ hours: 1 }),
          })
        }),
      )
      await harness.pg.query(
        "INSERT INTO oauth_consent(id,client_id,user_id,resources,scopes) VALUES ($1,'host',$2,$3,$4) ON CONFLICT (client_id,user_id) DO UPDATE SET id=EXCLUDED.id,scopes=EXCLUDED.scopes",
        [consent_id, userId, [config.resource], scopes],
      )
      Object.assign(state.access, { sub: userId, sid, consent_id })
    }
    await asUser(state.access.sub)
    const consentScopes = (value: readonly string[]) =>
      harness.pg.query('UPDATE oauth_consent SET scopes=$1 WHERE id=$2', [
        value,
        state.access.consent_id,
      ])
    const request = (method: string, params: unknown = {}) =>
      app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer delegated', accept },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      })
    const call = (name: string, args: unknown) => request('tools/call', { name, arguments: args })
    const list = async () => {
      const response = await request('tools/list')
      expect(response.statusCode).toBe(200)
      return read(response.body)
        .tools.map((tool: { name: string }) => tool.name)
        .sort()
    }
    const open = async (ref: string, id: string = SEED_IDS.userSuperAdmin, isNotice = false) => {
      const actor = await runtime.runPromise(loadPrincipalFromDb(id, true))
      if (!actor) {
        throw new Error('缺少夹具')
      }
      return runtime.runPromise(
        Effect.gen(function* () {
          return isNotice ? yield* openNoticeHandoff(ref) : yield* openHandoff(ref)
        }).pipe(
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
    return { app, runtime, state, now, request, call, list, open, close, asUser, consentScopes }
  }

  it('单次成功文本至多 16 KiB，目录整包至多 32 KiB，超出后不交付截断数据', async () => {
    const { request, call, close } = await setup()
    let text = ''
    let description = '边界'
    let structured = false
    const registrar = vi
      .spyOn(externalRegistrars[0], 'register')
      .mockImplementation(({ publish }) => {
        publish(
          {
            resource: 'dict_type',
            required: ['dict:read'],
            scopes: ['dict:read'],
            output: structured ? z.strictObject({ text: z.string() }) : undefined,
          },
          'testSize',
          description,
          z.strictObject({}),
          () => Effect.succeed({ text }),
        )
      })
    try {
      text =
        '界'.repeat(5000) +
        'a'.repeat(16384 - Buffer.byteLength(JSON.stringify({ text: '界'.repeat(5000) })))
      const content = read((await call('testSize', {})).body).content[0].text
      expect(Buffer.byteLength(content)).toBe(16384)
      structured = true
      const wrapped = read((await call('testSize', {})).body)
      expect(wrapped.isError).toBe(true)
      expect(wrapped.content[0].text).toContain('缩小查询范围')
      expect(wrapped.structuredContent).toBeUndefined()
      structured = false
      text += 'b'
      const tooLarge = read((await call('testSize', {})).body)
      expect(tooLarge.isError).toBe(true)
      expect(tooLarge.content[0].text).not.toContain(text)
      const initial = await request('tools/list')
      description += 'x'.repeat(32768 - initial.rawPayload.length)
      const boundary = await request('tools/list')
      expect(boundary.statusCode).toBe(200)
      expect(boundary.rawPayload.length).toBe(32768)
      description += 'x'
      const over = await request('tools/list')
      expect(over.statusCode).toBe(200)
      const first = read(over.body)
      expect(first.nextCursor).toEqual(expect.any(String))
      const second = await request('tools/list', { cursor: first.nextCursor })
      expect(second.statusCode).toBe(200)
      expect([...first.tools, ...read(second.body).tools].map((t) => t.name)).toEqual(
        read(boundary.body).tools.map((t: { name: string }) => t.name),
      )
      expect(over.rawPayload.length).toBeLessThanOrEqual(32768)
      expect(second.rawPayload.length).toBeLessThanOrEqual(32768)
      description += '字'.repeat(12000)
      const stale = await request('tools/list', { cursor: first.nextCursor })
      expect(stale.body).toContain('-32602')
    } finally {
      registrar.mockRestore()
      await close()
    }
  })

  it('按委托按需加载真实查询，扩展目录稳定翻页，收窄范围后旧游标和技能失效', async () => {
    const { state, request, call, close, consentScopes } = await setup()
    const original = externalRegistrars[0].register
    let copies = 0
    const registrar = vi.spyOn(externalRegistrars[0], 'register').mockImplementation((api) => {
      original(api)
      for (let i = 1; i <= copies; i++) {
        noticeList.publishIfAllowed(
          (name, description, input, execute, output) =>
            api.publish(
              {
                resource: 'notice',
                required: ['notice:read'],
                scopes: ['notice:read', 'notice:list'],
                output,
              },
              name + i,
              description,
              input,
              execute,
            ),
          api.access.allowed,
        )
      }
    })
    try {
      state.access.scope = 'notice:read'
      const small = await request('tools/list')
      expect(read(small.body).tools.map((t: { name: string }) => t.name)).toEqual([
        'getNoticeStatus',
      ])
      expectScope(await call('queryNotices', {}), 'notice:read notice:list')
      state.access.scope = 'role:read'
      expectScope(await call('queryRoleMembers', {}), 'role:read user:read')
      state.access.scope = scopes.join(' ')
      const medium = await request('tools/list')
      expect(read(medium.body).nextCursor).toBeUndefined()
      expect(medium.rawPayload.length).toBeGreaterThan(small.rawPayload.length)
      copies = 64
      const names: string[] = []
      async function collect(cursor?: string): Promise<string | undefined> {
        const response = await request('tools/list', { cursor })
        expect(response.rawPayload.length).toBeLessThanOrEqual(32768)
        const page = read(response.body)
        expect(page.tools.length).toBeGreaterThan(0)
        names.push(...page.tools.map((tool: { name: string }) => tool.name))
        expect(new Set(names).size).toBe(names.length)
        if (page.nextCursor) {
          await collect(page.nextCursor)
        }
        return page.nextCursor
      }
      const firstCursor = await collect()
      expect(names).toHaveLength(read(medium.body).tools.length + copies)
      expect(firstCursor).toBeTruthy()
      expect(read((await request('tools/list')).body).nextCursor).toEqual(firstCursor)
      expect((await request('tools/list', { cursor: firstCursor + 'x' })).body).toContain('-32602')
      await consentScopes(['notice:read', 'skills:read'])
      expect((await request('tools/list', { cursor: firstCursor })).body).toContain('-32602')
      expectUnknown(await call('readBusinessSkill', { name: 'notice-status' }))
    } finally {
      registrar.mockRestore()
      await close()
    }
  })

  it('工具收到 SDK 校验并转换后的参数，不再把输出当作原始输入解析', async () => {
    const { call, close } = await setup()
    const registrar = vi
      .spyOn(externalRegistrars[0], 'register')
      .mockImplementation(({ publish }) => {
        publish(
          { resource: 'dict_type', required: ['dict:read'], scopes: ['dict:read'] },
          'measureCode',
          '计算编码长度',
          z.strictObject({ code: z.string().transform((value) => value.length) }),
          ({ code }) => Effect.succeed({ length: code }),
        )
      })
    try {
      const result = read((await call('measureCode', { code: 'status' })).body)
      expect(result.content[0].text).toBe('{"length":6}')
    } finally {
      registrar.mockRestore()
      await close()
    }
  })

  it('旧版初始化、目录及 GET 和 DELETE 探测，支持单次无状态请求', async () => {
    const { app, request, close } = await setup()
    try {
      const init = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      })
      expect(init.statusCode).toBe(200)
      expect(read(init.body).protocolVersion).toBe('2025-06-18')
      const headers = {
        authorization: 'Bearer delegated',
        'mcp-protocol-version': '2025-06-18',
        accept,
      }
      const jsonOnly = await app.inject({
        method: 'POST',
        url,
        headers: { ...headers, accept: 'application/json' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      expect(jsonOnly.statusCode).toBe(406)
      const get = await app.inject({ method: 'GET', url, headers })
      expect(get.statusCode).toBe(405)
      expect(get.headers.allow).toBe('POST')
      const terminate = await app.inject({ method: 'DELETE', url, headers })
      expect(terminate.statusCode).toBe(405)
      expect(terminate.headers.allow).toBe('POST')
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} })
      const post = (size: number) =>
        app.inject({
          method: 'POST',
          url,
          headers: { ...headers, 'content-type': 'application/json' },
          payload: payload.padEnd(size),
        })
      const response = await post(8192)
      expect(response.statusCode).toBe(200)
      expect(read(response.body).tools).toContainEqual(
        expect.objectContaining({
          name: 'checkDictHealth',
          outputSchema: expect.objectContaining({ type: 'object' }),
        }),
      )
      expect((await post(8193)).statusCode).toBe(413)
    } finally {
      await close()
    }
  })

  it('新版先验证版本、正文元数据和镜像头，错误不回显原始输入', async () => {
    const { app, close } = await setup()
    const modern = '2026-07-28'
    const name = 'checkDictHealth'
    const post = (headers: Record<string, string> = {}, version = modern, tool = name) =>
      app.inject({
        method: 'POST',
        url,
        headers: {
          authorization: 'Bearer delegated',
          accept,
          'mcp-protocol-version': version,
          'mcp-method': 'tools/call',
          'mcp-name': tool,
          ...headers,
        },
        payload: {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: tool,
            arguments: { code: 'unknown_status' },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        },
      })
    try {
      const result = await post()
      expect(result.statusCode).toBe(200)
      expect(result.headers['content-type']).toContain('application/json')
      expect(read(result.body).structuredContent).toEqual({ status: null, available: 0 })
      expect(JSON.parse(read(result.body).content[0].text)).toEqual(
        read(result.body).structuredContent,
      )
      for (const response of [
        await post({ 'mcp-method': 'tools/list' }),
        await post({ 'mcp-name': 'unrelated' }),
        await post({ 'mcp-name': 'unrelated' }, modern, 'unpublished'),
        await post({ 'mcp-protocol-version': '2025-06-18' }),
      ]) {
        expect(response.statusCode).toBe(400)
        expect(response.json().error.code).toBe(-32020)
        expect(response.body).not.toContain('unknown_status')
      }
      const unsupported = await post({}, '2027-01-01')
      expect(unsupported.statusCode).toBe(400)
      expect(unsupported.json().error.data.supported).toContain(modern)
    } finally {
      await close()
    }
  })

  it.skipIf(!moduleAvailable('notices')).each([
    { scope: 'notice:read', notices: true, dicts: false },
    { scope: 'dict:read', notices: false, dicts: true },
    { scope: 'notice:read dict:read', notices: true, dicts: true },
    { scope: '', notices: false, dicts: false },
  ])('委托范围「$scope」同时约束工具发现和直接调用', async ({ scope, notices, dicts }) => {
    const { state, list, call, close } = await setup()
    try {
      state.access.scope = scope
      expect(await list()).toEqual(
        [
          ...(dicts ? ['checkDictHealth', 'findDictTypeByCode', 'queryDictTypes'] : []),
          ...(notices ? ['getNoticeStatus'] : []),
        ].sort(),
      )
      const status = await call('getNoticeStatus', notice)
      const projected = { id: notice.id, status: 'draft', updatedAt: expect.any(String) }
      const challenge = expect.stringContaining('scope="notice:read"')
      expect(status.statusCode).toBe(notices ? 200 : 403)
      expect(
        notices ? read(status.body).structuredContent : status.headers['www-authenticate'],
      ).toEqual(notices ? projected : challenge)
      const input = { code: 'record_status' }
      const results = [
        await call('findDictTypeByCode', input),
        await call('checkDictHealth', input),
        await call('queryDictTypes', {}),
      ]
      for (const result of results) {
        expect(result.statusCode).toBe(dicts ? 200 : 403)
        expect(
          dicts ? read(result.body).content[0].text : result.headers['www-authenticate'],
        ).toContain(dicts ? 'active' : 'scope="dict:read"')
      }
    } finally {
      await close()
    }
  })

  it.skipIf(!moduleAvailable('notices'))(
    '公告员工即使获全部委托也不能使用字典工具，撤权后原目录不能继续调用',
    async () => {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      const { list, call, close, asUser } = await setup()
      const { userMember, roleMember } = SEED_IDS
      await asUser(userMember)
      const before = await harness.pg.query<{ permissions: string[] }>(
        'SELECT permissions FROM roles WHERE id=$1',
        [roleMember],
      )
      try {
        await harness.pg.query(
          "UPDATE roles SET permissions=ARRAY['notice:read','dict:write'] WHERE id=$1",
          [roleMember],
        )
        expect(await list()).toEqual(['getNoticeStatus', 'queryNotices', 'readBusinessSkill'])
        expectUnknown(await call('checkDictHealth', { code: 'record_status' }))
        expectUnknown(await call('findDictTypeByCode', { code: 'record_status' }))
        expectUnknown(await call('queryDictTypes', {}))
        expectUnknown(await call('prepareDictDraft', draft))
        expectUnknown(await call('proposeDictItem', {}))
        expectInvalidInput(await call('readBusinessSkill', { name: 'dict-handoff' }))
        expect(
          read((await call('readBusinessSkill', { name: 'notice-status' })).body).structuredContent
            .name,
        ).toBe('notice-status')
        const page = read(
          (await call('queryNotices', { status: 'draft', pageSize: 1 })).body,
        ).structuredContent
        expect(page.pagination.total).toBeGreaterThan(0)
        expect(Object.keys(page.items[0]).sort()).toEqual(['id', 'status', 'updatedAt'])
        expectInvalidInput(await call('queryNotices', { pageSize: 51 }))
        expectInvalidInput(await call('getNoticeStatus', { ...notice, extra: '不可回显' }))
        const result = await call('getNoticeStatus', notice)
        expect(JSON.parse(read(result.body).content[0].text)).toEqual({
          id: notice.id,
          status: 'draft',
          updatedAt: expect.any(String),
        })
        const absent = await call('getNoticeStatus', { id: randomUUID() })
        expect(read(absent.body).isError).toBe(true)
        expect(absent.headers['www-authenticate']).toBeUndefined()
        const audit = await harness.pg.query(
          "SELECT resource_type, after_snapshot FROM audit_logs WHERE action='external:access' AND actor_id=$1 AND after_snapshot->>'operation'='getNoticeStatus' ORDER BY created_at",
          [userMember],
        )
        expect(audit.rows).toEqual(
          ['rejected', 'success', 'failed'].map((outcome) => ({
            resource_type: 'notice',
            after_snapshot: {
              source: 'external',
              operation: 'getNoticeStatus',
              outcome,
              subject: userMember,
              callId: expect.any(String),
              clientId: 'host',
              delegationId: expect.any(String),
            },
          })),
        )
        await harness.pg.query("UPDATE roles SET permissions='{}' WHERE id=$1", [roleMember])
        expectUnknown(await call('getNoticeStatus', notice))
        expectUnknown(await call('readBusinessSkill', { name: 'notice-status' }))
        expect(await list()).toEqual([])
      } finally {
        await harness.pg.query('UPDATE roles SET permissions=$1 WHERE id=$2', [
          before.rows[0]!.permissions,
          roleMember,
        ])
        vi.unstubAllEnvs()
        await close()
      }
    },
  )

  it.skipIf(!moduleAvailable('notices'))(
    '客户端范围上限禁止追加字典，委托缩减只能收窄令牌',
    async () => {
      const { state, list, call, close, consentScopes } = await setup({
        ...config,
        clients: config.clients.map((client) => ({ ...client, scopes: ['notice:read'] })),
      })
      try {
        state.access.scope = 'notice:read'
        expect(await list()).toEqual(['getNoticeStatus'])
        expectUnknown(await call('queryDictTypes', {}))
        await consentScopes(['dict:read'])
        expect(await list()).toEqual([])
        expectScope(await call('getNoticeStatus', notice), 'notice:read')
        await harness.pg.query("UPDATE oauth_resource SET allowed_scopes=ARRAY['dict:read']")
        expectUnknown(await call('getNoticeStatus', notice))
      } finally {
        await harness.pg.query('UPDATE oauth_resource SET allowed_scopes=NULL')
        await close()
      }
    },
  )

  async function browser(
    runtime: Awaited<ReturnType<typeof setup>>['runtime'],
    subject: string,
    sessionId: string,
  ) {
    const actor = await runtime.runPromise(loadPrincipalFromDb(subject, true))
    return (id: string, decision?: { version: number; digest: string }) =>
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
  }

  it('公告交接与提案分别授权，只有本人能核对保存，提案回执不包含草稿内容', async () => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
    const { runtime, state, list, call, open, close, consentScopes } = await setup()
    const subject = state.access.sub
    const inspect = await browser(runtime, subject, state.access.sid)
    const id = randomUUID()
    const draft = { id, title: '提议改稿' }
    const input = { ...draft, key: randomUUID() }
    try {
      await harness.pg.query(
        "INSERT INTO notices(id,title,content,publisher_id) VALUES ($1,'原始草稿','仅管理台可见',$2)",
        [id, subject],
      )
      state.access.scope = 'notice:read'
      expectScope(await call('prepareNoticeDraft', draft), 'notice:read notice:draft')
      expectScope(await call('proposeNoticeUpdate', input), 'notice:read notice:propose')
      state.access.scope = 'notice:read notice:draft notice:propose'
      expect(await list()).toEqual(['getNoticeStatus', 'prepareNoticeDraft', 'proposeNoticeUpdate'])
      expectInvalidInput(await call('prepareNoticeDraft', { ...draft, publishNow: true }))
      expectInvalidInput(await call('proposeNoticeUpdate', { ...input, targetScope: 'all' }))
      const link = read((await call('prepareNoticeDraft', draft)).body).structuredContent.link
      expect(link).toMatch(/^https:\/\/admin\.example\.test\/system\/notices#handoff=[\w-]{43}$/)
      const ref = link.split('=')[1]
      await expect(open(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(open(ref, SEED_IDS.userMember, true)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      await expect(open(ref, subject, true)).resolves.toMatchObject({
        notice: { id, title: '原始草稿' },
        draft: { title: draft.title },
        expectedVersion: expect.any(String),
      })
      await consentScopes(['notice:read', 'notice:propose'])
      await expect(open(ref, subject, true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      const propose = async () => {
        const response = await call('proposeNoticeUpdate', input)
        expect(response.body).not.toMatch(/提议改稿|原始草稿|仅管理台可见/)
        return read(response.body).structuredContent
      }
      const receipt = await propose()
      expect(receipt).toEqual({
        id: expect.any(String),
        state: 'pending',
        link: config.admin + '/system/notices#proposal=' + receipt.id,
      })
      await consentScopes(scopes)
      expect(await propose()).toEqual(receipt)
      expectUnknown(await call('confirm', { id: receipt.id }))
      const card = await inspect(receipt.id)
      expect(card).toMatchObject({
        state: 'pending',
        diff: { kind: 'notice', before: { title: '原始草稿' }, after: { title: draft.title } },
      })
      await expect(inspect(receipt.id, card)).resolves.toMatchObject({
        state: 'confirmed',
        result: { kind: 'notice', id },
      })
      expect(await propose()).toEqual({ ...receipt, state: 'confirmed' })
      await expect(open(ref, subject, true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      const rows = await harness.pg.query(
        'SELECT title, content, status FROM notices WHERE id=$1',
        [id],
      )
      expect(rows.rows).toEqual([{ title: draft.title, content: '仅管理台可见', status: 'draft' }])
    } finally {
      vi.unstubAllEnvs()
      await close()
    }
  })

  it.skipIf(!moduleAvailable('departments'))(
    '仅退出兼职后旧交接和待确认提案均失效，主部门及会话不变',
    async () => {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      const { runtime, state, call, open, close } = await setup()
      const subject = state.access.sub
      const remove = () =>
        harness.pg.query(
          'delete from user_departments where user_id=$1 and department_id=$2 and not is_primary',
          [subject, SEED_IDS.deptOps],
        )
      try {
        await harness.pg.query(
          'insert into user_departments(user_id,department_id,is_primary) values($1,$2,false)',
          [subject, SEED_IDS.deptOps],
        )
        const inspect = await browser(runtime, subject, state.access.sid)
        state.access.scope = 'dict:read dict:draft dict:propose'
        const ref = JSON.parse(
          read((await call('prepareDictDraft', draft)).body).content[0].text,
        ).link.slice(-43)
        const request = {
          code: 'record_status',
          value: 'scope_removed',
          label: '仅用于任职回归',
          key: randomUUID(),
        }
        const id = JSON.parse(
          read((await call('proposeDictItem', request)).body).content[0].text,
        ).link.split('=')[1]
        expect(await open(ref)).toEqual({ kind: 'draft', draft })
        const card = await inspect(id)
        await remove()
        await expect(open(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' })
        await expect(inspect(id, card)).rejects.toMatchObject({ code: 'NOT_FOUND' })
        expect(
          (await harness.pg.query('select state from proposals where id=$1', [id])).rows,
        ).toEqual([{ state: 'pending' }])
      } finally {
        await remove()
        vi.unstubAllEnvs()
        await close()
      }
    },
  )

  it('P4 宿主只提案，令牌过期不撤销委托，撤销同意后未决操作不可执行', async () => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
    const { runtime, state, call, request, now, close, consentScopes } = await setup()
    const code = 'external_p4'
    const input = { code, label: '正常', value: 'normal', key: randomUUID() }
    const subject = state.access.sub
    const sessionId = randomUUID()
    const inspect = await browser(runtime, subject, sessionId)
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
      expectScope(await call('proposeDictItem', input), 'dict:read dict:propose')
      state.access.scope = 'dict:read dict:propose'
      const id = await handoff(input)
      expect(await handoff(input)).toBe(id)
      expect(read((await call('proposeDictItem', { ...input, value: 'other' })).body).isError).toBe(
        true,
      )
      expectUnknown(await call('confirm', { id }))
      expectInvalidInput(await call('proposeDictItem', { ...input, action: 'confirm' }))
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
      await consentScopes(['dict:read'])
      // 外部撤权不能被管理台误判为本人的 Cookie 会话过期。
      await expect(inspect(second)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(inspect(second, pending)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await consentScopes(['dict:propose'])
      await expect(inspect(second, pending)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await harness.pg.query('UPDATE oauth_consent SET id=$1,scopes=$2 WHERE id=$3', [
        randomUUID(),
        scopes,
        state.access.consent_id,
      ])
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
      expect(challenge.headers['www-authenticate']).not.toMatch(/scope=|error=/)
      expect(
        (await app.inject({ method: 'POST', url, headers: { origin: 'https://untrusted.test' } }))
          .statusCode,
      ).toBe(403)
      const original = { ...state.access }
      const reject = async (patch: Partial<typeof original>, status = 401) => {
        state.access = { ...original, ...patch }
        const response = await request('tools/list')
        expect(response.statusCode).toBe(status)
        const invalid = expect.stringContaining('error="invalid_token"')
        expect(response.headers['www-authenticate']).toEqual(status === 401 ? invalid : undefined)
      }
      await reject({ aud: 'https://other.test' })
      await reject({ iss: 'https://other.test' })
      await reject({ client_id: 'other' })
      await reject({ sid: randomUUID() })
      await reject({ exp: now })
      await reject({ consent_id: randomUUID() })
      await reject({ sub: '' })
      await harness.pg.query("UPDATE oauth_client SET require_pkce=false WHERE client_id='host'")
      await reject({})
      await harness.pg.query("UPDATE oauth_client SET require_pkce=true WHERE client_id='host'")
      state.access.scope = 'dict:draft'
      expect(read((await request('tools/list')).body).tools).toEqual([])
      await harness.pg.query("UPDATE oauth_client SET disabled=true WHERE client_id='host'")
      await reject({})
      await harness.pg.query("UPDATE oauth_client SET disabled=false WHERE client_id='host'")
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
    const { request, call, state, close, asUser } = await setup()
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
      expectInvalidInput(await call('checkDictHealth', { code: 'record_status', extra: true }))
      const result = await call('findDictTypeByCode', { code: 'record_status' })
      expect(Object.keys(JSON.parse(read(result.body).content[0].text).record).sort()).toEqual([
        'code',
        'id',
        'name',
        'status',
      ])
      expectInvalidInput(await call('queryDictTypes', { pageSize: 21 }))
      expectInvalidInput(await call('prepareDictDraft', { ...draft, isPublic: true }))
      expectUnknown(await call('dicts_create', draft))
      expect((await call('queryDictTypes', { keyword: 'x'.repeat(8192) })).statusCode).toBe(413)
      state.access.scope = 'dict:read'
      const reduced = await request('tools/list')
      expect(
        read(reduced.body)
          .tools.map((t: { name: string }) => t.name)
          .sort(),
      ).toEqual(['checkDictHealth', 'findDictTypeByCode', 'queryDictTypes'])
      expectScope(await call('prepareDictDraft', draft), 'dict:read dict:draft')
      expectScope(await call('readBusinessSkill', { name: 'dict-handoff' }), 'skills:read')
      state.access.scope = scopes.join(' ')
      await asUser(SEED_IDS.userMember)
      expect((await request('tools/list')).body).not.toContain('prepareDictDraft')
      expectUnknown(await call('prepareDictDraft', draft))
    } finally {
      await close()
    }
  })

  it('同一令牌下撤销角色的写权限后旧草稿不可打开，撤销读权限后查询立即失效', async () => {
    const { call, open, close, asUser } = await setup()
    const member = SEED_IDS.userMember
    const role = SEED_IDS.roleMember
    await asUser(member)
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
      expectUnknown(await call('prepareDictDraft', draft))
      const before = await call('findDictTypeByCode', { code: 'record_status' })
      expect(before.statusCode).toBe(200)
      const page = JSON.parse(read(before.body).content[0].text).page.slice(-43)
      await harness.pg.query("UPDATE roles SET status='disabled' WHERE id=$1", [role])
      expectUnknown(await call('findDictTypeByCode', { code: 'record_status' }))
      await expect(open(page, member)).rejects.toMatchObject({ code: 'NOT_FOUND' })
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
    const { runtime, state, now, call, open, close, consentScopes } = await setup()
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
      await harness.pg.query('UPDATE session SET expires_at=now() WHERE id=$1', [state.access.sid])
      await checkDenied()
      await harness.pg.query("UPDATE session SET expires_at=now()+interval '1 hour' WHERE id=$1", [
        state.access.sid,
      ])
      const renewed = randomUUID()
      await harness.pg.query('UPDATE oauth_consent SET id=$1 WHERE id=$2', [
        renewed,
        state.access.consent_id,
      ])
      await checkDenied()
      await harness.pg.query('UPDATE oauth_consent SET id=$1 WHERE id=$2', [
        state.access.consent_id,
        renewed,
      ])
      await consentScopes(['dict:read'])
      await checkDenied()
      await consentScopes([...scopes])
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
      await replace({ version: 1 })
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
        "SELECT after_snapshot->>'outcome' AS outcome, after_snapshot->>'callId' AS id FROM audit_logs WHERE action='external:access' AND resource_type='dict_type' AND after_snapshot->>'operation'='prepareDictDraft' AND after_snapshot->>'outcome' IN ('generated','occupied')",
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
