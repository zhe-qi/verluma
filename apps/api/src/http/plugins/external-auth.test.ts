import { createHash, randomUUID } from 'node:crypto'

import { hashPassword } from 'better-auth/crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { ExternalAuthority } from '#infra/external-authority'
import { parseExternalConfig } from '#infra/external-config'
import { makeExternalOAuth } from '#infra/external-oauth'
import { registerExternalClients } from '#infra/external-register'
import { SessionStoreService } from '#infra/session-store'
import { moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { accounts, users, sessions, oauthClients, oauthConsents } from '@verluma/db/schema'

import { authPlugin } from './auth.plugin.ts'
import { externalPlugin } from './external.plugin.ts'

const origin = 'http://localhost:3000'
const issuer = origin + '/api/auth'
const resource = origin + '/api/admin/mcp'
const clientId = 'cli-test'
const redirect = 'http://127.0.0.1:47017/callback'
const desktop = 'desktop-test'
const desktopRedirect = 'http://127.0.0.1:47018/desktop'
const env = {
  NODE_ENV: 'test',
  APP_PUBLIC_URL: origin,
  ADMIN_ORIGIN: origin,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
} as const
const configured = {
  EXTERNAL_ENABLED: 'true',
  EXTERNAL_CLIENTS: JSON.stringify([
    {
      clientId,
      name: '测试终端',
      redirectUris: [redirect],
      scopes: ['dict:read', 'notice:read'],
    },
    {
      clientId: desktop,
      name: '测试桌面端',
      redirectUris: [desktopRedirect],
      scopes: ['notice:read'],
    },
  ]),
}
const credentials = { username: 'oauth-test', password: 'Test-only-passphrase-2026!' }
const userId = randomUUID()
const verifier = 'a'.repeat(48)
const query = {
  response_type: 'code',
  client_id: clientId,
  redirect_uri: redirect,
  scope: 'dict:read',
  state: 'test-state',
  resource,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
}

async function build(enabled: boolean, requireTwoFactor = false) {
  const harness = await createPgliteTestHarness()
  const db = drizzle({ client: harness.pg })
  const source = enabled ? configured : {}
  const config = parseExternalConfig(env, source)
  const runtime = ManagedRuntime.make(
    AuthService.layerLive(
      { ...env, AUTH_2FA_POLICY: requireTwoFactor ? 'all' : 'optional' },
      makeExternalOAuth(env, source),
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          harness.dbLayer,
          SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          redisLayerStub(),
          AuthzService.layer,
          AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
          Layer.succeed(ExternalAuthority, config),
        ),
      ),
    ),
  )
  const auth = await runtime.runPromise(AuthService)
  async function register(ids?: string[]) {
    if (!config) {
      throw new Error('测试未启动授权服务')
    }
    const clients = config.clients.filter((client) => !ids || ids.includes(client.clientId))
    return runtime.runPromise(
      registerExternalClients(await runtime.runPromise(DbService), { ...config, clients }),
    )
  }
  if (config) {
    await register()
  }
  const otherId = randomUUID()
  const password = await hashPassword(credentials.password)
  await db.insert(users).values([
    { id: userId, username: credentials.username, name: '授权测试' },
    { id: otherId, username: 'other-user', name: '未授权员工' },
  ])
  await db.insert(accounts).values([
    { userId, accountId: userId, providerId: 'credential', password },
    { userId: otherId, accountId: otherId, providerId: 'credential', password },
  ])
  const app = Fastify()
  const baseContext = await runtime.context()
  await app.register(authPlugin, { auth, publicUrl: origin, baseContext })
  await app.register(externalPlugin, { baseContext })
  const login = (username = credentials.username) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/username',
      headers: { origin },
      payload: { ...credentials, username },
    })
  return {
    app,
    db,
    auth,
    pg: harness.pg,
    login,
    register,
    close: async () => {
      await app.close()
      await runtime.dispose()
      await harness.close()
    },
  }
}

describe('可裁剪的员工授权入口', () => {
  let ctx: Awaited<ReturnType<typeof build>>
  beforeAll(async () => {
    ctx = await build(true)
    return ctx.close
  }, 30_000)
  beforeEach(async () => {
    await ctx.db.delete(oauthConsents).where(eq(oauthConsents.userId, userId))
  })

  it('仅启用时提供根路径发现、资源路径别名和签名公钥', async () => {
    const publicApp = await build(false)
    try {
      await Promise.all(
        [
          '/.well-known/oauth-protected-resource',
          '/.well-known/oauth-protected-resource/api/admin/mcp',
        ].map(async (path) => {
          expect((await publicApp.app.inject(path)).statusCode).toBe(404)
          const reply = await ctx.app.inject(path)
          expect(reply.statusCode).toBe(200)
          expect(reply.json()).toMatchObject({ resource, authorization_servers: [issuer] })
        }),
      )
      expect((await publicApp.app.inject('/api/auth/jwks')).statusCode).toBe(404)
      expect(publicApp.auth.verifyMcpToken).toBeUndefined()
      const rootMetadata = await ctx.app.inject('/.well-known/oauth-authorization-server/api/auth')
      expect(rootMetadata.statusCode).toBe(200)
      const head = await ctx.app.inject({
        method: 'HEAD',
        url: '/.well-known/oauth-authorization-server/api/auth',
      })
      expect(head.statusCode).toBe(200)
      expect(head.body).toBe('')
      expect(rootMetadata.json()).toMatchObject({
        issuer,
        authorization_endpoint: issuer + '/oauth2/authorize',
        token_endpoint: issuer + '/oauth2/token',
        jwks_uri: issuer + '/jwks',
        grant_types_supported: ['authorization_code'],
      })
      expect(rootMetadata.json()).not.toHaveProperty('registration_endpoint')
      expect(
        (await ctx.app.inject('/api/auth/.well-known/oauth-authorization-server')).json(),
      ).toEqual(rootMetadata.json())
      const jwks = await ctx.app.inject('/api/auth/jwks')
      expect(jwks.statusCode).toBe(200)
      expect(jwks.json().keys[0].kid).toBeTruthy()
      expect(jwks.json().keys[0]).not.toHaveProperty('d')
    } finally {
      await publicApp.close()
    }
  })

  const authorize = (input: Record<string, string>, headers: Record<string, string> = {}) =>
    ctx.app.inject({
      url: '/api/auth/oauth2/authorize?' + new URLSearchParams(input),
      headers: { accept: 'application/json', ...headers },
    })
  const consent = (cookie: string, signed: string, accept = true) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/consent',
      headers: { origin, cookie },
      payload: { accept, oauth_query: signed },
    })

  const exchange = (code: string, cookie: string, client = query) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/token',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: client.client_id,
        redirect_uri: client.redirect_uri,
        resource,
      }).toString(),
    })

  it('会话签发不附加 JWT；协议、登录与授权管理严格分开', async () => {
    const login = await ctx.login()
    expect(login.statusCode).toBe(200)
    const cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ')
    const bearer = { authorization: 'Bearer ' + login.headers['set-auth-token'] }
    const session = await ctx.app.inject({ url: '/api/auth/get-session', headers: { cookie } })
    expect(session.json().user.id).toBe(userId)
    expect(session.headers['set-auth-jwt']).toBeUndefined()
    expect((await ctx.app.inject({ url: '/api/auth/token', headers: { cookie } })).statusCode).toBe(
      404,
    )
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/auth/oauth2/register', payload: {} }))
        .statusCode,
    ).toBe(404)
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/auth/oauth2/create-client',
          payload: {},
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404)
    expect(
      (
        await ctx.app.inject({
          url: '/api/auth/oauth2/get-consents',
          headers: { ...bearer, cookie },
        })
      ).statusCode,
    ).toBe(401)
    expect((await authorize(query, bearer)).statusCode).toBe(401)
    expect(await ctx.auth.verifyMcpToken!(String(login.headers['set-auth-token']))).toBeNull()
    const [record] = await ctx.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, session.json().session.id))
    await ctx.db
      .update(sessions)
      .set({ deviceBound: true, publicKey: '{}' })
      .where(eq(sessions.id, record!.id))
    try {
      expect((await authorize(query, { cookie })).statusCode).toBe(401)
      const discovery = await ctx.app.inject({
        url: '/api/auth/jwks',
        headers: { cookie, ...bearer },
      })
      expect(discovery.statusCode).toBe(200)
      expect(discovery.headers['set-cookie']).toBeUndefined()
      const token = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/token',
        headers: { ...bearer, cookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'grant_type=client_credentials',
      })
      expect(token.statusCode).toBe(400)
      expect(token.headers['set-cookie']).toBeUndefined()
    } finally {
      await ctx.db
        .update(sessions)
        .set({ deviceBound: false, publicKey: null })
        .where(eq(sessions.id, record!.id))
    }
  })

  it('缺少 PKCE、资源地址或范围时不跳登录，越权范围、未登记客户端及回调均拒绝', async () => {
    const bad = await Promise.all(
      [
        { scope: '' },
        { scope: 'dict:propose' },
        { client_id: 'other' },
        { resource: origin },
        { resource: '' },
        { redirect_uri: redirect + '?other=1' },
        { code_challenge_method: 'plain' },
        { code_challenge: '' },
        { scope: 'notice:read offline_access' },
      ].map((override) => authorize({ ...query, ...override })),
    )
    expect(bad.map((r) => r.statusCode)).toEqual(Array(bad.length).fill(400))
  })

  it('回环地址只允许端口变化，达到复验时限必须先登录，过期原同意页仍可取消', async () => {
    const login = await ctx.login()
    const cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ')
    const requested = {
      ...query,
      redirect_uri: 'http://127.0.0.1:40004/callback',
      prompt: 'consent',
    }
    const page = new URL((await authorize(requested, { cookie })).json().url)
    expect(page.pathname).toBe('/oauth/consent')
    const sessionId = page.searchParams.get('ba_pl')!
    await ctx.db
      .update(sessions)
      .set({ createdAt: sql`now() - interval '6 minutes'` })
      .where(eq(sessions.id, sessionId))
    const stale = await consent(cookie, page.searchParams.toString())
    expect(stale.statusCode).toBe(403)
    expect(stale.json().code).toBe('FRESH_SESSION_REQUIRED')
    const deletion = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/delete-consent',
      headers: { cookie, origin },
      payload: { id: randomUUID(), accept: false },
    })
    expect(deletion.statusCode).toBe(403)
    expect(deletion.json().code).toBe('FRESH_SESSION_REQUIRED')
    const cancel = await consent(cookie, page.searchParams.toString(), false)
    expect(new URL(cancel.json().url).searchParams.get('error')).toBe('access_denied')
    const relogin = await authorize(requested, { cookie })
    const signIn = new URL(relogin.json().url)
    expect(signIn.pathname).toBe('/sign-in')
    expect(signIn.searchParams.get('prompt')?.split(' ')).toContain('consent')
  })

  it('强制两步验证的账号未完成设置时不能授权', async () => {
    const restricted = await build(true, true)
    try {
      const login = await restricted.login()
      const cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ')
      const response = await restricted.app.inject({
        url: '/api/auth/oauth2/authorize?' + new URLSearchParams(query),
        headers: { cookie },
      })
      expect(response.statusCode).toBe(403)
      expect(response.json().code).toBe('TWO_FACTOR_REQUIRED')
    } finally {
      await restricted.close()
    }
  })

  it('登录恢复后再次检查账号，签名同意页仅对应的浏览器会话可提交', async () => {
    const begin = await authorize(query)
    expect(begin.statusCode).toBe(200)
    const signIn = new URL(begin.json().url)
    expect(signIn.pathname).toBe('/sign-in')
    const resume = () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { origin, accept: 'application/json' },
        payload: { ...credentials, oauth_query: signIn.searchParams.toString() },
      })
    await ctx.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, userId))
    try {
      const denied = await resume()
      expect(denied.statusCode).toBe(403)
      expect(denied.json().code).toBe('PASSWORD_CHANGE_REQUIRED')
    } finally {
      await ctx.db.update(users).set({ mustChangePassword: false }).where(eq(users.id, userId))
    }
    const login = await resume()
    expect(login.statusCode).toBe(200)
    const page = new URL(login.json().url)
    expect(page.pathname).toBe('/oauth/consent')
    expect(page.searchParams.getAll('ba_param')).toEqual(
      expect.arrayContaining(['client_id', 'redirect_uri', 'scope', 'resource', 'ba_pl']),
    )
    const signed = page.searchParams.toString()
    const preview = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/public-client-prelogin',
      headers: { origin },
      payload: { client_id: clientId, oauth_query: signed },
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json()).toMatchObject({ client_id: clientId, client_name: '测试终端' })
    const first = login.cookies.map((c) => c.name + '=' + c.value).join('; ')
    const second = (await ctx.login()).cookies.map((c) => c.name + '=' + c.value).join('; ')
    expect((await consent(second, signed)).statusCode).toBe(400)
    expect((await consent(first, signed + '&scope=notice:read')).statusCode).toBe(400)
    const cancel = await consent(first, signed, false)
    expect(cancel.statusCode).toBe(200)
    expect(cancel.json().redirect).toBe(true)
    expect(new URL(cancel.json().url).searchParams.get('error')).toBe('access_denied')
    expect(await ctx.db.select().from(oauthConsents)).toEqual([])
    const accepted = await consent(first, signed)
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().redirect).toBe(true)
    const code = new URL(accepted.json().url).searchParams.get('code')
    expect(Boolean(code)).toBe(true)
    const token = await exchange(code!, second)
    expect(token.statusCode).toBe(200)
    expect(token.json()).not.toHaveProperty('refresh_token')
    expect(token.json().expires_in).toBeGreaterThan(0)
    expect(token.json().expires_in).toBeLessThanOrEqual(3600)
    const claims = await ctx.auth.verifyMcpToken!(token.json().access_token)
    const [agreement] = await ctx.db.select().from(oauthConsents)
    expect(claims).toMatchObject({
      iss: issuer,
      aud: resource,
      sub: userId,
      client_id: clientId,
      consent_id: agreement!.id,
      scope: 'dict:read',
      sid: page.searchParams.get('ba_pl'),
    })
    const revoke = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/revoke',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: second },
      payload: new URLSearchParams({
        client_id: clientId,
        token: token.json().access_token,
        token_type_hint: 'access_token',
      }).toString(),
    })
    // Provider 无法通过协议端点撤销无状态 JWT，实际撤销依赖员工删除授权及每次请求的数据库复核。
    expect(revoke.statusCode).toBe(400)
    expect(revoke.json().error).toBe('unsupported_token_type')
    const multi = await authorize({ ...query, scope: 'dict:read notice:read' }, { cookie: first })
    expect(
      (await consent(first, new URL(multi.json().url).searchParams.toString())).statusCode,
    ).toBe(200)
    const [expanded] = await ctx.db.select().from(oauthConsents)
    expect(expanded!.id).toBe(agreement!.id)
    const shrink = await authorize(query, { cookie: first })
    const confirm = new URL(shrink.json().url)
    expect(confirm.pathname).toBe('/oauth/consent')
    expect((await consent(first, confirm.searchParams.toString())).statusCode).toBe(200)
    const [limited] = await ctx.db.select().from(oauthConsents)
    expect(limited!.id).not.toBe(agreement!.id)
    expect(limited!.scopes).toEqual(['dict:read'])
  })

  it('两客户端授权彼此隔离，其他员工不可撤销，同名重建不恢复旧令牌和旧授权码', async () => {
    const cookie = (await ctx.login()).cookies.map((c) => c.name + '=' + c.value).join('; ')
    const other = (await ctx.login('other-user')).cookies
      .map((c) => c.name + '=' + c.value)
      .join('; ')
    const second = {
      ...query,
      client_id: desktop,
      redirect_uri: desktopRedirect,
      scope: 'notice:read',
    }
    const issue = async (client: typeof query) => {
      const page = new URL((await authorize(client, { cookie })).json().url)
      expect(page.pathname).toBe('/oauth/consent')
      const accepted = await consent(cookie, page.searchParams.toString())
      const code = new URL(accepted.json().url).searchParams.get('code')!
      const token = await exchange(code, cookie, client)
      expect(token.statusCode).toBe(200)
      return token.json<{ access_token: string }>().access_token
    }
    const check = async (token: string) =>
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/admin/mcp',
          headers: {
            authorization: 'Bearer ' + token,
            accept: 'application/json, text/event-stream',
          },
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        })
      ).statusCode
    const remove = (employee: string, id: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/delete-consent',
        headers: { cookie: employee, origin },
        payload: { id },
      })
    const grants = async (employee: string) =>
      (
        await ctx.app.inject({
          url: '/api/auth/oauth2/get-consents',
          headers: { cookie: employee },
        })
      ).json<{ clientId: string; id: string; scopes: string[] }[]>()
    const registeredId = async () => {
      const [row] = await ctx.db
        .select({ id: oauthClients.id })
        .from(oauthClients)
        .where(eq(oauthClients.clientId, clientId))
      return row?.id
    }

    expect((await authorize({ ...second, scope: 'dict:read' }, { cookie })).statusCode).toBe(400)
    const first = await issue(query)
    const another = await issue(second)
    const approvals = await grants(cookie)
    expect(approvals).toHaveLength(2)
    const a = approvals.find((c) => c.clientId === clientId)!
    const b = approvals.find((c) => c.clientId === desktop)!
    expect(a.scopes).toEqual(['dict:read'])
    expect(b.scopes).toEqual(['notice:read'])
    expect(await grants(other)).toEqual([])
    expect((await remove(other, a.id)).statusCode).toBe(401)
    expect(await check(first)).toBe(200)
    expect(await check(another)).toBe(200)

    expect((await remove(cookie, a.id)).statusCode).toBe(200)
    expect(await check(first)).toBe(401)
    expect(await check(another)).toBe(200)
    expect(await grants(cookie)).toEqual([b])
    const session = await ctx.app.inject({ url: '/api/auth/get-session', headers: { cookie } })
    expect(session.json().user.id).toBe(userId)

    const renewed = await issue(query)
    const pending = new URL((await authorize(query, { cookie })).json().url).searchParams.get(
      'code',
    )!
    expect(pending).toBeTruthy()
    const originalId = await registeredId()
    expect(originalId).toBeTruthy()
    await ctx.register([desktop])
    expect(await registeredId()).toBeUndefined()
    await ctx.register()
    expect(await registeredId()).not.toBe(originalId)
    expect(await grants(cookie)).toEqual([b])
    const rebuilt = await issue(query)
    expect(await check(rebuilt)).toBe(200)
    expect(await check(renewed)).toBe(401)
    expect((await exchange(pending, cookie)).statusCode).toBe(400)
    expect(await check(another)).toBe(200)
  })

  it.skipIf(!moduleAvailable('notices'))(
    '公告员工使用真实 JWT 调用工具，同秒撤销重授、跨设备缩权再恢复后旧令牌和授权码均不可用',
    async () => {
      const noticeId = randomUUID()
      const roleId = randomUUID()
      await ctx.pg.query(
        "INSERT INTO roles(id,code,name,permissions) VALUES ($1,'notice_reader','公告读者',ARRAY['notice:read'])",
        [roleId],
      )
      await ctx.pg.query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$2)', [userId, roleId])
      await ctx.pg.query(
        "INSERT INTO notices(id,title,content,publisher_id) VALUES ($1,'测试公告','正文不得回传',$2)",
        [noticeId, userId],
      )
      const login = await ctx.login()
      const cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ')
      const second = (await ctx.login()).cookies.map((c) => c.name + '=' + c.value).join('; ')
      const employeeBearer = String(login.headers['set-auth-token'])
      const other = await ctx.login('other-user')
      const foreignCookie = other.cookies.map((c) => c.name + '=' + c.value).join('; ')
      const request = (token: string, tool?: string) =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/admin/mcp',
          headers: {
            cookie: foreignCookie,
            accept: 'application/json, text/event-stream',
            ...(token && { authorization: 'Bearer ' + token }),
          },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: tool ? 'tools/call' : 'tools/list',
            params: tool ? { name: tool, arguments: { id: noticeId } } : {},
          },
        })
      const result = (body: string) => {
        const line = body.split('\n').find((s) => s.startsWith('data:'))
        return JSON.parse(line ? line.slice(5) : body).result
      }
      const prepare = async (needsConsent: boolean, scope = 'notice:read', device = cookie) => {
        const response = await authorize({ ...query, scope }, { cookie: device })
        const next = new URL(response.json().url)
        expect(next.pathname).toBe(needsConsent ? '/oauth/consent' : '/callback')
        const callback = needsConsent
          ? await consent(device, next.searchParams.toString())
          : response
        expect(callback.statusCode).toBe(200)
        return new URL(callback.json().url).searchParams.get('code')!
      }
      const issue = async (code: string) => {
        const reply = await exchange(code, foreignCookie)
        expect(reply.statusCode).toBe(200)
        return reply.json<{ access_token: string }>().access_token
      }
      // 固定 SDK 使用的挂钟，使新旧授权在同一秒签发，不能只凭 iat 或更新时间判断连续性。
      vi.useFakeTimers({ toFake: ['Date'], now: await Effect.runPromise(Clock.currentTimeMillis) })
      try {
        const first = await issue(await prepare(true))
        const pending = await prepare(false)
        expect((await request('')).statusCode).toBe(401)
        expect((await request(employeeBearer)).statusCode).toBe(401)
        expect(
          await Effect.runPromise(
            ctx.auth.getSessionBearerOnly(
              new Headers({
                authorization: 'Bearer ' + first,
                cookie: foreignCookie,
              }),
            ),
          ),
        ).toBeNull()
        const list = await request(first)
        expect(list.statusCode).toBe(200)
        expect(result(list.body).tools.map((t: { name: string }) => t.name)).toEqual([
          'getNoticeStatus',
        ])
        const call = await request(first, 'getNoticeStatus')
        expect(call.statusCode).toBe(200)
        expect(JSON.parse(result(call.body).content[0].text)).toEqual({
          id: noticeId,
          status: 'draft',
          updatedAt: expect.any(String),
        })
        expect((await request(first, 'queryDictTypes')).json().error.code).toBe(-32602)
        const [old] = await ctx.db.select().from(oauthConsents)
        const remove = await ctx.app.inject({
          method: 'POST',
          url: '/api/auth/oauth2/delete-consent',
          headers: { cookie, origin },
          payload: { id: old!.id },
        })
        expect(remove.statusCode).toBe(200)
        expect((await request(first)).statusCode).toBe(401)
        const next = await issue(await prepare(true))
        const [fresh] = await ctx.db.select().from(oauthConsents)
        expect(fresh!.id).not.toBe(old!.id)
        expect(fresh!.createdAt.getTime()).toBe(old!.createdAt.getTime())
        expect(await ctx.auth.verifyMcpToken!(next)).toMatchObject({
          iat: Math.floor(old!.createdAt.getTime() / 1000),
          consent_id: fresh!.id,
        })
        expect((await request(first)).statusCode).toBe(401)
        const late = await exchange(pending, foreignCookie)
        expect(late.statusCode).toBe(400)
        expect(late.json().error).toBe('invalid_grant')
        expect(late.json().access_token).toBeUndefined()
        expect((await request(next)).statusCode).toBe(200)

        const pendingChange = await prepare(false)
        const expanded = await issue(await prepare(true, 'notice:read dict:read', second))
        expect(await ctx.auth.verifyMcpToken!(next)).toMatchObject({
          scope: 'notice:read',
          consent_id: fresh!.id,
        })
        expect(await ctx.auth.verifyMcpToken!(expanded)).toMatchObject({
          scope: 'notice:read dict:read',
          consent_id: fresh!.id,
        })
        // 扩权不赋予员工原本没有的本地业务权限。另一设备取消缩权也不改变原有授权。
        expect((await request(next, 'getNoticeStatus')).statusCode).toBe(200)
        expect((await request(expanded, 'queryDictTypes')).json().error.code).toBe(-32602)
        const prompted = new URL((await authorize(query, { cookie })).json().url)
        const cancel = await consent(cookie, prompted.searchParams.toString(), false)
        expect(new URL(cancel.json().url).searchParams.get('error')).toBe('access_denied')
        expect((await request(expanded, 'getNoticeStatus')).statusCode).toBe(200)
        const limited = await issue(await prepare(true, 'dict:read', second))
        expect((await request(limited, 'getNoticeStatus')).statusCode).toBe(403)
        expect((await request(expanded)).statusCode).toBe(401)
        expect((await request(next)).statusCode).toBe(401)

        const restored = await issue(await prepare(true, 'notice:read dict:read'))
        expect((await request(restored, 'getNoticeStatus')).statusCode).toBe(200)
        expect((await request(expanded)).statusCode).toBe(401)
        expect((await request(next)).statusCode).toBe(401)
        expect((await exchange(pendingChange, foreignCookie)).statusCode).toBe(400)
        const logout = await ctx.app.inject({
          method: 'POST',
          url: '/api/auth/sign-out',
          headers: { cookie, origin },
          payload: {},
        })
        expect(logout.statusCode).toBe(200)
        expect((await request(restored, 'getNoticeStatus')).statusCode).toBe(401)
      } finally {
        vi.useRealTimers()
      }
    },
  )
})
