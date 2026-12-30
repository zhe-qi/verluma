import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { adminRouter as authRouter } from '#features/auth/router'
import { rpcPlugin } from '#http/plugins/rpc.plugin'
import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { openCredentials } from '#infra/enterprise-identity/credentials'
import { EnvService, parseEnv } from '#infra/env'
import { SessionStoreService } from '#infra/session-store'
import { SseHubService } from '#shared/sse-hub'
import { withDirectoryFixture } from '#testing/enterprise-directory-fixture'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { authLayerStub, redisLayerStub } from '#testing/stubs/index'
import {
  auditLogs,
  enterpriseConnectors,
  enterpriseIdentities,
  roles,
  userRoles,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { adminRouter } from './router.ts'

const origin = 'http://localhost:5173'
const admin = { cookie: 'better-auth.session_token=test-admin' }
const manager = { cookie: 'better-auth.session_token=test-manager' }
const application = { platform: 'dingtalk', enterpriseId: 'corp-01', appId: 'app-01' }
const key = randomBytes(32).toString('base64')
const tenantId = randomUUID()
const config = {
  tenantId,
  keyring: { active: 'v1', keys: { v1: key } },
  applications: [{ ...application, appSecret: 'fixture-secret', dingtalkHrm: true }],
  jobs: [],
}
const mapping = {
  roots: ['101', '103'],
  departments: [
    { externalId: '101', departmentId: SEED_IDS.deptRd },
    { externalId: '103', departmentId: SEED_IDS.deptOps },
  ],
  primaryOverrides: [{ subjectId: 'employee-1', externalId: '101' }],
  allowCreate: true,
  links: [],
  rules: [],
}

function expectRedacted(raw: string) {
  for (const secret of [
    'appSecret',
    'credentials',
    'keyring',
    'fixture-secret',
    'fixture-token',
    key,
  ]) {
    expect(raw).not.toContain(secret)
  }
}

async function build(harness: PgliteTestHarness, file?: string) {
  const env = parseEnv({
    NODE_ENV: 'test',
    ADMIN_ORIGIN: origin,
    APP_PUBLIC_URL: 'http://localhost:3000',
    BETTER_AUTH_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    ENTERPRISE_SYNC_CONFIG_FILE: file,
    ENTERPRISE_GRANT_TTL_SECONDS: '3600',
    ENTERPRISE_EXPANSION_THRESHOLD: '1',
  })
  const redis = redisLayerStub()
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(EnvService, env),
      harness.dbLayer,
      redis,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      AuthzService.layer.pipe(Layer.provide(redis)),
      SseHubService.layer({ subscribeBroadcast: false }),
    ),
  )
  const app = Fastify()
  onTestFinished(async () => {
    await app.close()
    await runtime.dispose()
  })
  const expiresAt = Temporal.Instant.fromEpochMilliseconds(
    await runtime.runPromise(Clock.currentTimeMillis),
  ).add({ hours: 1 })
  const session = (userId: string) => ({
    userId,
    sessionId: randomUUID(),
    email: null,
    name: '测试账号',
    expiresAt: expiresAt.toString(),
  })
  const local = session(SEED_IDS.userSuperAdmin)
  const sessions = await runtime.runPromise(SessionStoreService)
  await runtime.runPromise(
    sessions.seedSession({
      id: local.sessionId,
      userId: local.userId,
      token: randomUUID(),
      ipAddress: '127.0.0.1',
      userAgent: 'test',
      expiresAt,
    }),
  )
  const auth = await runtime.runPromise(
    AuthService.pipe(
      // 只替换会话入口，主体查询、权限中间件、密码复验和凭证核销走真实链路。
      Effect.provide(
        authLayerStub({
          sessionsByCookie: { 'test-admin': local, 'test-manager': session(SEED_IDS.userMember) },
          sessionsByBearer: { 'admin-bearer': local },
        }),
      ),
    ),
  )
  await app.register(rpcPlugin, {
    env,
    auth,
    effectRuntime: runtime,
    maxBodySize: 65536,
    routers: {
      admin: { auth: authRouter, enterpriseIdentity: adminRouter },
      client: {},
      public: {},
    },
  })
  async function rpc(
    operation: string,
    input: object = {},
    headers: Record<string, string> = admin,
  ) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc/admin/' + operation,
      headers: { origin, ...headers },
      payload: { json: input },
    })
    expectRedacted(response.body)
    return { status: response.statusCode, data: response.json().json }
  }
  const call = (
    operation: keyof typeof adminRouter,
    input: object = {},
    headers: Record<string, string> = admin,
  ) => rpc('enterpriseIdentity/' + operation, input, headers)
  async function prove(operation: 'connect' | 'confirm' | 'reconcile' | 'rotate', input: object) {
    const first = await call(operation, input)
    expect(first).toMatchObject({
      status: 403,
      data: { code: 'STEP_UP_REQUIRED', data: { stepUp: { method: 'password', reusable: false } } },
    })
    const verified = await rpc('auth/verifyStepUp', {
      challenge: first.data.data.stepUp.challenge,
      method: 'password',
      password: 'VerlumaAdmin!2026',
    })
    expect(verified.status).toBe(200)
    return { ...admin, 'x-verluma-step-up': String(verified.data.proof) }
  }
  return { call, prove }
}

describe.skipIf(!hasDepartmentScope)('企业身份管理 RPC', () => {
  let harness: PgliteTestHarness
  let file: string
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    const db = drizzle({ client: harness.pg })
    await seedDatabase(db)
    // 即使拥有 user:write，普通管理员也不能读取企业接入信息。
    const roleId = randomUUID()
    await db.insert(roles).values({
      id: roleId,
      code: 'enterprise_test_manager',
      name: '账号管理员',
      permissions: ['user:write'],
      dataScope: 'ALL',
    })
    await db.insert(userRoles).values({ userId: SEED_IDS.userMember, roleId })
    const directory = await mkdtemp(join(tmpdir(), 'verluma-enterprise-router-'))
    file = join(directory, 'config.json')
    await writeFile(file, JSON.stringify(config), { mode: 0o600 })
    return async () => {
      await rm(directory, { recursive: true, force: true })
      await harness.close()
    }
  }, 60000)

  it('未配置应用时只向本地超管返回未配置状态', async () => {
    const { call } = await build(harness)
    expect(await call('status')).toEqual({
      status: 200,
      data: { configured: false, applications: [], connectors: [] },
    })
    expect(
      await call('approveRecovery', {
        id: randomUUID(),
        subjectId: 'employee-1',
        requestId: randomUUID(),
      }),
    ).toMatchObject({
      status: 403,
      data: { code: 'STEP_UP_REQUIRED', data: { stepUp: { method: 'passkey', reusable: false } } },
    })
    expect(await call('status', {}, {})).toMatchObject({
      status: 401,
      data: { code: 'UNAUTHORIZED' },
    })
    expect(await call('status', {}, manager)).toMatchObject({
      status: 403,
      data: { code: 'FORBIDDEN' },
    })
  })

  it('配置中企业应用缺少合法租户时拒绝处理，错误响应不暴露配置内容', async () => {
    const invalidFile = file + '.invalid'
    await writeFile(invalidFile, JSON.stringify({ ...config, tenantId: 'invalid' }), {
      mode: 0o600,
    })
    const { call } = await build(harness, invalidFile)
    expect(await call('status')).toMatchObject({ status: 400, data: { code: 'VALIDATION_ERROR' } })
  })

  it('已复验的超管也不能连接未在服务端登记的应用', async () => {
    const { call, prove } = await build(harness, file)
    const unknown = { ...application, appId: 'unknown' }
    const proof = await prove('connect', unknown)
    expect(await call('connect', unknown, proof)).toMatchObject({
      status: 400,
      data: { code: 'VALIDATION_ERROR' },
    })
  })

  it('有效超管 Bearer 及混合凭证均不能代替管理台 Cookie，客户端不能选租户', async () => {
    const { call } = await build(harness, file)
    const bearer = { authorization: 'Bearer admin-bearer' }
    expect(await call('status', {}, bearer)).toMatchObject({
      status: 401,
      data: { code: 'UNAUTHORIZED' },
    })
    expect(await call('status', {}, { ...admin, ...bearer })).toMatchObject({
      status: 401,
      data: { code: 'UNAUTHORIZED' },
    })
    expect(await call('status', {}, manager)).toMatchObject({
      status: 403,
      data: { code: 'FORBIDDEN' },
    })
    expect((await call('status', { tenantId: randomUUID() })).status).toBe(400)
    expect(await call('preview', { id: randomUUID(), mapping }, manager)).toMatchObject({
      status: 403,
      data: { code: 'FORBIDDEN' },
    })
  })

  it('连接、预览、确认与手动核对使用服务端凭证，复验不可重放，状态和审计不含密钥', async () => {
    const { call, prove } = await build(harness, file)
    const db = drizzle({ client: harness.pg })
    const originalFetch = globalThis.fetch
    // 强制所有平台请求只连接测试回环端口，使用各接口原始响应校验真实适配器。
    await withDirectoryFixture('dingtalk', 'joined', async (_, options) => {
      if (!options.origin) {
        throw new Error('缺少回环服务地址')
      }
      const local = options.origin
      const http = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
        if (
          !(url instanceof URL) ||
          !['https://api.dingtalk.com', 'https://oapi.dingtalk.com'].includes(url.origin)
        ) {
          throw new Error('拒绝未知的企业请求')
        }
        const loopback = new URL(local)
        loopback.pathname = url.pathname
        loopback.search = url.search
        return originalFetch(loopback, init)
      })
      try {
        expect(await call('status')).toEqual({
          status: 200,
          data: { configured: true, applications: [application], connectors: [] },
        })
        const connectProof = await prove('connect', application)
        expect(await db.select().from(enterpriseConnectors)).toHaveLength(0)
        const connected = await call('connect', application, connectProof)
        expect(connected).toMatchObject({ status: 200, data: { id: expect.any(String) } })
        const id = String(connected.data.id)
        expect(await call('connect', application, connectProof)).toMatchObject({
          status: 403,
          data: { code: 'STEP_UP_REQUIRED' },
        })
        const [stored] = await db.select().from(enterpriseConnectors)
        expect(stored).toMatchObject({ id, tenantId, ...application })
        expect(stored?.credentials).not.toContain('fixture-secret')
        expect(openCredentials(stored!, config.keyring, stored!.credentials).dingtalkHrm).toBe(true)
        expect(http).not.toHaveBeenCalled()

        const inspected = await call('inspect', { id, roots: mapping.roots, roleIds: [] })
        expect(inspected).toMatchObject({
          status: 200,
          data: {
            complete: true,
            departments: expect.arrayContaining([
              { externalId: '101', name: '部门101', parentId: null },
              { externalId: '102', name: '部门102', parentId: '101' },
              { externalId: '103', name: '部门103', parentId: null },
            ]),
            members: [expect.objectContaining({ subjectId: 'employee-1', primaryId: null })],
            capabilities: expect.arrayContaining([
              { key: 'roles', state: 'unverified', detail: expect.any(String) },
              { key: 'primary', state: 'limited', detail: expect.any(String) },
            ]),
          },
        })
        expect((await call('history', { id })).data.items).toEqual([])
        expect((await call('history', { id, before: 'bad' })).status).toBe(400)
        expect((await call('history', { id }, manager)).status).toBe(403)
        const planned = await call('preview', { id, mapping })
        expect(planned).toMatchObject({
          status: 200,
          data: { state: 'preview', proof: expect.stringMatching(/^[a-f0-9]{64}$/), expansions: 1 },
        })
        const input = { id, mapping, proof: planned.data.proof }
        const originalProof = await prove('confirm', input)
        expect(
          await call('confirm', { ...input, proof: '0'.repeat(64) }, originalProof),
        ).toMatchObject({
          status: 403,
          data: { code: 'STEP_UP_REQUIRED' },
        })
        expect(await call('confirm', input, originalProof)).toMatchObject({
          status: 403,
          data: { code: 'STEP_UP_REQUIRED' },
        })
        const confirmProof = await prove('confirm', input)
        expect(await db.select().from(enterpriseIdentities)).toHaveLength(0)
        expect(await call('confirm', input, confirmProof)).toMatchObject({
          status: 200,
          data: { state: 'applied' },
        })
        expect(await call('confirm', input, confirmProof)).toMatchObject({
          status: 403,
          data: { code: 'STEP_UP_REQUIRED' },
        })
        expect(await db.select().from(enterpriseIdentities)).toHaveLength(1)

        const reconcileProof = await prove('reconcile', { id })
        expect(await call('reconcile', { id }, reconcileProof)).toMatchObject({
          status: 200,
          data: { state: 'applied', expansions: 0 },
        })
        expect(await call('reconcile', { id }, reconcileProof)).toMatchObject({
          status: 403,
          data: { code: 'STEP_UP_REQUIRED' },
        })
        const history = await call('history', { id })
        expect(history).toMatchObject({
          status: 200,
          data: {
            items: [
              { trigger: 'manual', processed: 1, total: 1, resumable: false },
              { trigger: 'apply', processed: 1, total: 1, mapping },
              { trigger: 'preview', processed: 0, total: 1 },
            ],
          },
        })
        expect(JSON.stringify(history)).not.toContain('proof')
        expect((await call('history', { id, before: '2' })).data.items).toHaveLength(1)
        expect((await call('resume', { id, version: '2' })).data.code).toBe('STEP_UP_REQUIRED')
        const status = await call('status')
        expect(status).toMatchObject({
          status: 200,
          data: {
            configured: true,
            applications: [application],
            connectors: [{ ...application, id, lastState: 'applied', mapping }],
          },
        })
        expect(JSON.stringify(status.data)).not.toContain(stored!.credentials)
        const preview = await call('preview', { id, mapping })
        const pending = { id, mapping, proof: preview.data.proof }
        const next = { active: 'v2', keys: { v2: randomBytes(32).toString('base64') } }
        const replacement = {
          // 保持通讯录内容和应用密钥一致，单独验证轮换密钥版本及回调凭证会使旧预览失效。
          appSecret: 'fixture-secret',
          token: 'fixture-token',
          aesKey: 'fixture-aes',
        }
        const configure = (appId: string) =>
          writeFile(
            file,
            JSON.stringify({
              ...config,
              keyring: next,
              applications: [{ ...application, appId, ...replacement }],
            }),
          )
        const prior = await db.select().from(enterpriseConnectors)
        await configure('different-app')
        const rotate = { id }
        expect((await call('rotate', rotate, await prove('rotate', rotate))).status).toBe(400)
        expect(await db.select().from(enterpriseConnectors)).toEqual(prior)
        await configure(application.appId)
        const verified = await prove('rotate', rotate)
        expect(await call('rotate', rotate, verified)).toEqual({ status: 200, data: { id } })
        expect((await call('rotate', rotate, verified)).data.code).toBe('STEP_UP_REQUIRED')
        const [rotated] = await db.select().from(enterpriseConnectors)
        expect(rotated?.version).toBe(prior[0]!.version + 1n)
        expect(openCredentials(rotated!, next, rotated!.credentials)).toEqual(replacement)
        expect(() => openCredentials(rotated!, config.keyring, rotated!.credentials)).toThrow(
          '企业凭证处理失败',
        )
        expect((await call('confirm', pending, await prove('confirm', pending))).data.state).toBe(
          'blocked',
        )
        const audit = JSON.stringify(await db.select().from(auditLogs))
        expectRedacted(audit)
        expect(audit).toContain('enterprise:rotate')
        expect(audit).not.toContain(replacement.aesKey)
        expect(audit).not.toContain(rotated!.credentials)
        expect(audit).not.toContain(stored!.credentials)
      } finally {
        http.mockRestore()
      }
    })
  }, 30000)
})
