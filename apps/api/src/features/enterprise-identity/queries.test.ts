import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Effect, Layer, ManagedRuntime } from 'effect'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'

import { verifyStepUp } from '#features/auth/service'
import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { sealCredentials } from '#infra/enterprise-identity/credentials'
import { EnvService, parseEnv } from '#infra/env'
import { InboxService } from '#infra/inbox.layer'
import { SessionStoreService } from '#infra/session-store'
import { setUserDepartments, userMemberships } from '#shared/data-scope/strategy'
import { loadAccountAccessState, loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext, type RequestContext } from '#shared/request-context'
import { guardStepUp } from '#shared/step-up'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import {
  enterpriseConnectors,
  enterpriseIdentities,
  enterpriseSyncRuns,
  users,
  sessions,
  userNotifications,
  twoFactors,
  auditLogs,
} from '@verluma/db/schema'
import { seedDatabase, SEED_IDS as ids } from '@verluma/db/seed'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import * as provisioning from './provisioning.ts'

const origin = 'https://admin.example.test'
const envFor = (file?: string) =>
  parseEnv({
    NODE_ENV: 'test',
    ADMIN_ORIGIN: origin,
    APP_PUBLIC_URL: origin,
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
    S3_ENDPOINT: origin,
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    OTEL_EXPORTER_OTLP_ENDPOINT: origin,
    AUTH_DBSC_ENABLED: 'true',
    AUTH_2FA_POLICY: 'optional',
    ENTERPRISE_SYNC_CONFIG_FILE: file,
    ENTERPRISE_GRANT_TTL_SECONDS: '3600',
    ENTERPRISE_EXPANSION_THRESHOLD: '1',
  })

async function authenticatorCode(uri: string) {
  const secret = new URL(uri).searchParams.get('secret')!
  const bits = Array.from(secret, (char) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0'),
  ).join('')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(
    BigInt(Math.floor((await Effect.runPromise(Clock.currentTimeMillis)) / 30000)),
  )
  const digest = createHmac('sha1', key).update(counter).digest()
  return String(
    (digest.readUInt32BE(digest[digest.length - 1]! & 15) & 0x7fffffff) % 1000000,
  ).padStart(6, '0')
}

const cookie = (res: Response, name: string) => {
  const found = res.headers
    .getSetCookie()
    .find((item) => item.includes(name + '=') && !item.includes(name + '=;'))
  expect(found).toContain('HttpOnly')
  expect(found).toContain('Secure')
  return found!.split(';')[0]!
}

it('未配置、未安装部门或非同源时企业登录保持关闭', () => {
  expect(moduleRegistry.auth(envFor())?.route('/enterprise/start')).toBeUndefined()
  const env = envFor('test.json')
  expect(
    moduleRegistry
      .auth({ ...env, ENTERPRISE_EXPANSION_THRESHOLD: undefined })
      ?.route('/enterprise/start'),
  ).toBeUndefined()
  expect(
    moduleRegistry
      .auth({ ...env, BETTER_AUTH_URL: 'https://other.example.test' })
      ?.route('/enterprise/start'),
  ).toBeUndefined()
  expect(moduleRegistry.auth(env)?.route('/enterprise/start')).toBe(
    hasDepartmentScope ? 'login' : undefined,
  )
})

it.runIf(hasDepartmentScope)(
  '真实会话签发、首次绑定、跨站及重放拦截和离职反查',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'enterprise-login-test-'))
    const file = join(dir, 'settings.json')
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      await rm(dir, { recursive: true, force: true })
    })
    vi.stubEnv('EXTERNAL_ENABLED', 'true')
    vi.stubEnv(
      'EXTERNAL_CLIENTS',
      JSON.stringify([
        {
          clientId: 'demo',
          name: 'demo',
          redirectUris: ['https://client.example.test/callback'],
          scopes: ['user:read'],
        },
      ]),
    )
    const env = envFor(file)
    const extension = moduleRegistry.auth(env)
    expect(extension?.route('/oauth2/token')).toBe(
      moduleRegistry.installedModuleIds.includes('external') ? 'protocol' : undefined,
    )
    const tenantId = randomUUID(),
      id = randomUUID(),
      userId = randomUUID()
    const app = {
      tenantId,
      id,
      platform: 'dingtalk' as const,
      enterpriseId: 'test-corp',
      appId: 'test-app',
    }
    const keyring = { active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }
    const config = { tenantId, keyring, login: [{ connectorId: id, web: true, client: true }] }
    await writeFile(file, JSON.stringify(config))
    const harness = await createPgliteTestHarness()
    const db = drizzle({ client: harness.pg })
    await seedDatabase(db)
    const deps = Layer.mergeAll(
      harness.dbLayer,
      Layer.succeed(EnvService, env),
      redisLayerStub(),
      AuthzService.layer,
      InboxService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
    )
    const runtime = ManagedRuntime.make(
      AuthService.layerLive(env, extension).pipe(Layer.provideMerge(deps)),
    )
    onTestFinished(async () => {
      await runtime.dispose()
      await harness.close()
    })
    const context = await runtime.context()
    const auth = Context.get(context, AuthService)
    const request = async (
      path: string,
      body?: object,
      cookies = '',
      headers: Record<string, string> = {},
    ) =>
      auth.handler(
        new Request(origin + '/api/auth/' + path, {
          method: body ? 'POST' : 'GET',
          body: body ? JSON.stringify(body) : undefined,
          headers: {
            ...(body ? { origin, 'content-type': 'application/json' } : {}),
            ...(cookies ? { cookie: cookies } : {}),
            ...headers,
          },
        }),
        context,
      )
    const local = await request('sign-in/username', {
      username: 'member',
      password: 'VerlumaMember!2026',
    })
    const localSession = cookie(local, 'session_token')
    expect((await request('two-factor/enable', { password: '' }, localSession)).ok).toBe(false)
    expect((await request('two-factor/enable', { password: 'incorrect' }, localSession)).ok).toBe(
      false,
    )
    expect(
      (await request('two-factor/enable', { password: 'VerlumaMember!2026' }, localSession)).ok,
    ).toBe(true)
    const startBody = { id, mode: 'web' }
    const start = async () => {
      const res = await request('enterprise/start', startBody)
      expect(res.status).toBe(200)
      const { url } = z.object({ url: z.url() }).parse(await res.json())
      const state = new URL(url).searchParams.get('state')
      expect(new URL(url).searchParams.get('redirect_uri')).toBe(
        origin + '/api/auth/enterprise/callback/dingtalk',
      )
      return {
        nonce: cookie(res, '__Host-verluma-enterprise'),
        path: 'enterprise/callback/dingtalk?authCode=demo&state=' + state,
      }
    }
    const login = async () => {
      const { path, nonce } = await start()
      const callback = await request(path, undefined, nonce)
      expect(callback.headers.get('location')).toBe(origin + '/sign-in#enterprise-login')
      return request('enterprise/complete', {}, nonce)
    }
    const subjectId = 'employee-1'
    const mapping = {
      roots: ['101'],
      departments: [{ externalId: '101', departmentId: ids.deptRd }],
      rules: [],
      allowCreate: false,
      links: [],
      primaryOverrides: [],
    }
    await db
      .insert(users)
      .values({ id: userId, name: 'test', username: 'enterprise-test', enterpriseManaged: true })
    await runtime.runPromise(setUserDepartments(userId, ids.deptRd, [ids.deptRd]))
    await db.insert(enterpriseConnectors).values({
      ...app,
      credentials: sealCredentials(app, keyring, { appSecret: 'test-app-secret' }),
      version: 1n,
      lastSuccessAt: sql`now()`,
    })
    await db.insert(enterpriseIdentities).values({
      tenantId,
      connectorId: id,
      userId,
      subjectId,
      subjectType: 'userid',
      departmentIds: [ids.deptRd],
      status: 'active',
    })
    expect(await (await request('enterprise/options')).json()).toEqual([])
    await db.insert(enterpriseSyncRuns).values({
      tenantId,
      connectorId: id,
      version: 1n,
      actorId: ids.userSuperAdmin,
      state: 'applied',
      report: { trigger: 'apply', mapping },
    })
    expect(await (await request('enterprise/options')).json()).toEqual([
      { id, platform: 'dingtalk', enterpriseId: 'test-corp', web: true, client: true },
    ])
    const member = {
      subjectId,
      departmentIds: ['101'],
      primaryId: '101',
      roles: [],
      leaderDepartmentIds: [],
      status: 'active' as const,
    }
    const directory = vi
      .spyOn(provisioning, 'readEnterpriseDirectory')
      .mockResolvedValue({ complete: true, members: [member] })
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      switch (path) {
        case '/v1.0/oauth2/accessToken':
          return Response.json({ accessToken: 'test-app-token', expireIn: 7200 })
        case '/v1.0/oauth2/userAccessToken':
          return Response.json({ accessToken: 'test-user-token', corpId: app.enterpriseId })
        case '/v1.0/contact/users/me':
          return Response.json({ unionId: 'stable' })
        case '/topapi/user/getbyunionid':
          return Response.json({ errcode: 0, result: { contact_type: 0, userid: subjectId } })
        case '/topapi/v2/user/getuserinfo':
          return Response.json({ errcode: 0, result: { userid: subjectId } })
        default:
          throw new Error('意外请求')
      }
    })
    expect(
      (await request('enterprise/start', startBody, '', { origin: 'https://other.example.test' }))
        .ok,
    ).toBe(false)
    expect(
      (await request('enterprise/start', startBody, '', { authorization: 'Bearer invalid' }))
        .status,
    ).toBe(401)
    await Promise.all(
      ['feishu', 'wecom'].map(async (source) => {
        const attempt = await start()
        const mismatch = await request(
          attempt.path.replace('/dingtalk?', '/' + source + '?'),
          undefined,
          attempt.nonce,
        )
        expect(mismatch.headers.get('location')).toBe(origin + '/sign-in#enterprise-login-failed')
      }),
    )
    const spoofed = await start()
    expect(
      (
        await request(spoofed.path + '&iss=https://other.example.test', undefined, spoofed.nonce)
      ).headers.get('location'),
    ).toBe(origin + '/sign-in#enterprise-login-failed')
    expect(upstream).not.toHaveBeenCalled()
    const { nonce, path } = await start()
    expect((await request(path)).headers.get('location')).toBe(
      origin + '/sign-in#enterprise-login-failed',
    )
    expect(upstream).not.toHaveBeenCalled()
    const callback = await request(path, undefined, nonce)
    expect(callback.headers.get('location')).toBe(origin + '/sign-in#enterprise-login')
    expect((await request(path, undefined, nonce)).headers.get('location')).toBe(
      origin + '/sign-in#enterprise-login-failed',
    )
    // 即使浏览器已完成平台回跳，账号代次变更也不能再签发 Cookie。
    await db
      .update(users)
      .set({ sessionEpoch: sql`${users.sessionEpoch}+1` })
      .where(eq(users.id, userId))
    expect((await request('enterprise/complete', {}, nonce)).ok).toBe(false)
    expect(directory).not.toHaveBeenCalled()
    const unavailable = async () => {
      const challenge = await start()
      const result = await request(challenge.path, undefined, challenge.nonce)
      return result.headers.get('location')
    }
    await db
      .update(enterpriseIdentities)
      .set({ subjectId: 'other' })
      .where(eq(enterpriseIdentities.userId, userId))
    expect(await unavailable()).toBe(origin + '/sign-in#enterprise-login-failed')
    await db
      .update(enterpriseIdentities)
      .set({ subjectId, verifiedAt: sql`now()-interval '2 hours'` })
      .where(eq(enterpriseIdentities.userId, userId))
    expect(await unavailable()).toBe(origin + '/sign-in#enterprise-login-failed')
    await db
      .update(enterpriseIdentities)
      .set({ verifiedAt: sql`now()` })
      .where(eq(enterpriseIdentities.userId, userId))
    expect(directory).not.toHaveBeenCalled()
    // 即使仍有旧成功记录，存在未完成的人工确认时不能使用旧映射登录。
    await db.insert(enterpriseSyncRuns).values({
      tenantId,
      connectorId: id,
      version: 2n,
      actorId: ids.userSuperAdmin,
      state: 'running',
      report: { trigger: 'apply', mapping, processed: 1, total: 2 },
    })
    expect(await (await request('enterprise/options')).json()).toEqual([])
    await db.delete(enterpriseSyncRuns).where(eq(enterpriseSyncRuns.version, 2n))

    const rotated = await start()
    await db
      .update(enterpriseConnectors)
      .set({ credentials: sealCredentials(app, keyring, { appSecret: 'new-secret' }) })
      .where(eq(enterpriseConnectors.id, id))
    expect((await request(rotated.path, undefined, rotated.nonce)).headers.get('location')).toBe(
      origin + '/sign-in#enterprise-login-failed',
    )
    const fresh = await start()
    // 无配置变化的定时核对不能打断扫码流程。
    await db
      .update(enterpriseConnectors)
      .set({ version: 2n })
      .where(eq(enterpriseConnectors.id, id))
    await request(fresh.path, undefined, fresh.nonce)
    const ready = await request('enterprise/complete', {}, fresh.nonce)
    expect(ready.status).toBe(200)
    expect(directory.mock.calls[0]?.[2]).toMatchObject({ loginSubjectId: subjectId })
    expect(await ready.json()).toEqual({ ok: true })
    expect(ready.headers.has('secure-session-registration')).toBe(true)
    expect(ready.headers.has('set-auth-token')).toBe(false)
    expect((await request('enterprise/complete', {}, fresh.nonce)).ok).toBe(false)
    const session = cookie(ready, 'session_token')
    expect((await runtime.runPromise(loadAccountAccessState(userId)))?.enrollmentRequired).toBe(
      true,
    )
    const enabled = await request('two-factor/enable', { password: '' }, session)
    expect(enabled.status).toBe(200)
    const { totpURI, backupCodes } = z
      .object({ totpURI: z.string(), backupCodes: z.array(z.string()) })
      .parse(await enabled.json())
    const bound = await request(
      'two-factor/verify-totp',
      { code: await authenticatorCode(totpURI) },
      session,
    )
    expect(bound.status).toBe(200)
    expect(bound.headers.has('set-auth-token')).toBe(false)
    expect((await runtime.runPromise(loadAccountAccessState(userId)))?.enrollmentRequired).toBe(
      false,
    )
    expect(
      (await request('two-factor/disable', { password: '' }, cookie(bound, 'session_token'))).ok,
    ).toBe(false)

    // 真实绑定密钥必须能完成业务复验，不能退回到托管账号并不存在的本地密码。
    const me = await runtime.runPromise(loadPrincipalFromDb(userId, true))
    const live = await runtime.runPromise(
      auth.getSession(new Headers({ cookie: cookie(bound, 'session_token') })),
    )
    expect(me?.enterpriseManaged).toBe(true)
    expect(live?.userId).toBe(userId)
    if (!me || !live) {
      throw new Error('绑定后的会话不可用')
    }
    const ctx: RequestContext = {
      authMode: 'cookie',
      traceId: 'enterprise-login',
      user: me,
      sessionId: live.sessionId,
      ipAddress: null,
      userAgent: null,
    }
    const guard = (stepUpProof?: string) =>
      guardStepUp({ ...ctx, stepUpProof }, 'always', ['users', 'assignRoles'], { id: userId })
    const denied = await runtime.runPromise(Effect.flip(guard()))
    expect(denied.stepUp?.method).toBe('totp')
    const { proof } = await runtime.runPromise(
      verifyStepUp({
        method: 'totp',
        challenge: denied.stepUp!.challenge,
        code: await authenticatorCode(totpURI),
      }).pipe(
        Effect.provideService(CurrentActor, me),
        Effect.provideService(CurrentRequestContext, ctx),
      ),
    )
    await runtime.runPromise(guard(proof))
    expect((await runtime.runPromise(Effect.flip(guard(proof)))).code).toBe('STEP_UP_REQUIRED')

    const pending = await login()
    expect(await pending.json()).toEqual({ twoFactorRedirect: true, recoveryAvailable: true })
    expect(pending.headers.has('secure-session-registration')).toBe(false)
    const factor = cookie(pending, 'two_factor')
    expect(
      (
        await request(
          'two-factor/verify-backup-code',
          { code: backupCodes[0], trustDevice: true },
          factor,
        )
      ).ok,
    ).toBe(false)
    const loggedIn = await request(
      'two-factor/verify-backup-code',
      { code: backupCodes[0] },
      factor,
    )
    expect(loggedIn.status).toBe(200)
    expect(await loggedIn.json()).toEqual({ ok: true })
    expect(loggedIn.headers.has('secure-session-registration')).toBe(true)
    expect(loggedIn.headers.has('set-auth-token')).toBe(false)
    expect(
      (await request('two-factor/verify-backup-code', { code: backupCodes[1] }, factor)).ok,
    ).toBe(false)

    expect((await request('enterprise/recovery', {}, factor)).ok).toBe(false)
    expect((await request('enterprise/recovery', {}, '')).ok).toBe(false)
    const client = await request('enterprise/start', { id, mode: 'client' })
    const inline = await request(
      'enterprise/complete',
      { code: 'demo', state: z.object({ state: z.string() }).parse(await client.json()).state },
      cookie(client, '__Host-verluma-enterprise'),
    )
    const stale = cookie(inline, 'two_factor')
    await db
      .update(users)
      .set({ sessionEpoch: sql`${users.sessionEpoch}+1` })
      .where(eq(users.id, userId))
    expect(
      (await request('two-factor/verify-backup-code', { code: backupCodes[1] }, stale)).ok,
    ).toBe(false)
    directory.mockResolvedValueOnce({ complete: false, members: [] })
    expect((await login()).ok).toBe(false)
    expect(
      (await db.select().from(sessions).where(eq(sessions.userId, userId))).length,
    ).toBeGreaterThan(0)

    // 仅完成企业扫码不能直接覆盖已绑定的验证器。新设备先证明持有密钥，再由本地超管独立复核。
    const prepare = async () => {
      const pending = cookie(await login(), 'two_factor')
      const res = await request('enterprise/recovery', {}, pending)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(res.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false)
      const draft = z
        .object({ totpURI: z.string(), backupCodes: z.array(z.string()) })
        .parse(await res.json())
      const code = await authenticatorCode(draft.totpURI)
      const submitted = await request('enterprise/recovery', { code }, pending)
      expect(submitted.status).toBe(200)
      expect((await request('enterprise/recovery', { code }, pending)).ok).toBe(false)
      const { requestId } = z.object({ requestId: z.uuid() }).parse(await submitted.json())
      return { requestId, draft }
    }
    const factorBefore = await db.select().from(twoFactors).where(eq(twoFactors.userId, userId))
    const { requestId, draft } = await prepare()
    expect(await db.select().from(twoFactors).where(eq(twoFactors.userId, userId))).toEqual(
      factorBefore,
    )
    const { approveRecovery } = await import('./service.ts')
    const supervisor = (await runtime.runPromise(loadPrincipalFromDb(ids.userSuperAdmin, true)))!
    const approve = (reference: string, actor = supervisor, subject = subjectId) =>
      approveRecovery({ id, subjectId: subject, requestId: reference }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provideService(CurrentRequestContext, { ...ctx, user: actor, cookieOnly: true }),
      )
    expect((await runtime.runPromise(Effect.flip(approve(requestId, me)))).code).toBe('FORBIDDEN')
    expect(
      (await runtime.runPromise(Effect.flip(approve(requestId, supervisor, 'other')))).code,
    ).toBe('CONFLICT')
    directory.mockResolvedValueOnce({ complete: false, members: [] })
    expect((await runtime.runPromise(Effect.flip(approve(requestId)))).code).toBe('CONFLICT')
    expect(await db.select().from(twoFactors).where(eq(twoFactors.userId, userId))).toEqual(
      factorBefore,
    )
    await runtime.runPromise(approve(requestId))
    expect((await runtime.runPromise(Effect.flip(approve(requestId)))).code).toBe('CONFLICT')
    expect(await db.select().from(sessions).where(eq(sessions.userId, userId))).toHaveLength(0)
    const history = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'enterprise:recover-factor'))
    expect(history).toMatchObject([{ actorId: supervisor.id, resourceId: userId }])
    expect(JSON.stringify(history)).not.toContain(draft.backupCodes[0]!)
    expect(
      await db.select().from(userNotifications).where(eq(userNotifications.recipientId, userId)),
    ).toHaveLength(1)
    const next = cookie(await login(), 'two_factor')
    expect(
      (await request('two-factor/verify-backup-code', { code: backupCodes[2] }, next)).ok,
    ).toBe(false)
    expect(
      (await request('two-factor/verify-backup-code', { code: draft.backupCodes[0] }, next)).ok,
    ).toBe(true)
    const newFactor = cookie(await login(), 'two_factor')
    expect(
      (
        await request(
          'two-factor/verify-totp',
          { code: await authenticatorCode(draft.totpURI) },
          newFactor,
        )
      ).ok,
    ).toBe(true)
    const abandoned = await prepare()
    directory.mockResolvedValueOnce({ complete: true, members: [{ ...member, status: 'left' }] })
    expect((await runtime.runPromise(Effect.flip(approve(abandoned.requestId)))).code).toBe(
      'CONFLICT',
    )
    expect(await db.select().from(sessions).where(eq(sessions.userId, userId))).toHaveLength(0)
    expect(await unavailable()).toBe(origin + '/sign-in#enterprise-login-failed')
    expect(
      await db
        .select({ status: users.status, userMemberships })
        .from(users)
        .where(eq(users.id, userId)),
    ).toEqual([{ status: 'disabled', userMemberships: [] }])
    expect(
      (
        await db.select().from(enterpriseIdentities).where(eq(enterpriseIdentities.userId, userId))
      )[0]?.status,
    ).toBe('left')
    expect(
      await db.select().from(auditLogs).where(eq(auditLogs.resourceId, userId)),
    ).toContainEqual(
      expect.objectContaining({
        afterSnapshot: expect.objectContaining({ trigger: 'login', status: 'left' }),
      }),
    )
  },
  60000,
)
