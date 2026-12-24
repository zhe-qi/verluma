import { assert, describe, it } from '@effect/vitest'
import { hashPassword } from 'better-auth/crypto'
import { Cause, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, expectTypeOf } from 'vitest'

import { CurrentRequestContext } from '#shared/request-context'
import { solveCapChallenge } from '#testing/cap-solver'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub, storageLayerStub } from '#testing/stubs/index'
import { createWideEventCollector, withWideEvent } from '@verluma/runtime'

import { AuditService, type AuditLogInput } from './audit.layer.ts'
import { AuthService } from './auth.layer.ts'
import { AuthzService } from './authz.layer.ts'
import { CaptchaService } from './captcha.layer.ts'
import { parseEnv } from './env.ts'
import { IdempotencyService } from './idempotency.layer.ts'
import { SessionStoreService } from './session-store.ts'
import { StorageService } from './storage.layer.ts'

describe('Step 7 幂等底座与对称 Stub 外部适配层', () => {
  let harness: PgliteTestHarness

  it.effect('审计按首参限定动作，测试桩记录完整资源和动作', () =>
    Effect.gen(function* () {
      const entries: AuditLogInput[] = []
      const audit = yield* AuditService.pipe(Effect.provide(auditLayerStub(entries)))
      yield* audit.record('user', { action: 'auth:change-password' })
      yield* audit.record('user', { action: 'user:reset-password' })
      assert.deepStrictEqual(entries, [
        { resourceType: 'user', action: 'auth:change-password' },
        { resourceType: 'user', action: 'user:reset-password' },
      ])
      type RoleArgs = Parameters<typeof audit.record<'role'>>
      expectTypeOf<['role', { action: 'role:list' }]>().not.toExtend<RoleArgs>()
      expectTypeOf<['role', { action: 'role:updaet' }]>().not.toExtend<RoleArgs>()
      expectTypeOf<['role', { action: 'user:reset-password' }]>().not.toExtend<RoleArgs>()
      expectTypeOf<['role', 'user']>().not.toExtend<Parameters<typeof audit.record>[0]>()
      expectTypeOf(audit.record<'role' | 'user'>)
        .parameter(1)
        .toBeNever()
    }),
  )

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('IdempotencyService：同体原样重放、异体 422、绝不缓存 5xx', () =>
    Effect.gen(function* () {
      const idem = yield* IdempotencyService
      let execCount = 0

      yield* Effect.gen(function* () {
        // 1. 首次执行并缓存 201 响应
        const first = yield* idem.execute(
          { scope: 'u1:POST:/dicts', key: 'key-1', payload: { code: 'a', name: 'A' } },
          Effect.sync(() => {
            execCount += 1
            return { status: 201, headers: { 'x-demo': '1' }, body: { id: 'd1' } }
          }),
        )
        assert.isFalse(first.replayed)
        assert.strictEqual(first.response.status, 201)
        assert.strictEqual(execCount, 1)

        // 2. 同键同体（字段顺序不同仍哈希一致）-> 原样重放且不重复执行业务
        const second = yield* idem.execute(
          { scope: 'u1:POST:/dicts', key: 'key-1', payload: { name: 'A', code: 'a' } },
          Effect.sync(() => {
            execCount += 1
            return { status: 201, body: { id: 'should-not-run' } }
          }),
        )
        assert.isTrue(second.replayed)
        assert.deepStrictEqual(second.response.body, { id: 'd1' })
        assert.strictEqual(execCount, 1)

        // 3. 同键异体 -> 422 IDEMPOTENCY_KEY_MISMATCH
        const mismatchExit = yield* Effect.exit(
          idem.execute(
            { scope: 'u1:POST:/dicts', key: 'key-1', payload: { code: 'b', name: 'B' } },
            Effect.succeed({ status: 201, body: { id: 'x' } }),
          ),
        )
        if (Exit.isSuccess(mismatchExit)) {
          throw new Error('期望异体幂等键返回 422')
        }
        const mismatchErr = Cause.squash(mismatchExit.cause) as { code: string; status: number }
        assert.strictEqual(mismatchErr.code, 'IDEMPOTENCY_KEY_MISMATCH')
        assert.strictEqual(mismatchErr.status, 422)

        // 4. 5xx 绝不缓存：首次返回 503 后，二次重试必须再次执行并成功
        let retryExec = 0
        const first5xx = yield* idem.execute(
          { scope: 'u1:POST:/dicts', key: 'key-5xx', payload: { code: 'c' } },
          Effect.sync(() => {
            retryExec += 1
            return { status: 503, body: { error: 'busy' } }
          }),
        )
        assert.strictEqual(first5xx.response.status, 503)

        const secondAfter5xx = yield* idem.execute(
          { scope: 'u1:POST:/dicts', key: 'key-5xx', payload: { code: 'c' } },
          Effect.sync(() => {
            retryExec += 1
            return { status: 200, body: { ok: true } }
          }),
        )
        assert.isFalse(secondAfter5xx.replayed)
        assert.strictEqual(secondAfter5xx.response.status, 200)
        assert.strictEqual(retryExec, 2)
      }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
    }).pipe(Effect.provide(IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)))),
  )

  it.effect('AuthzService / CaptchaService / StorageService / AuditService 闭环', () =>
    Effect.gen(function* () {
      const authz = yield* AuthzService
      const captcha = yield* CaptchaService
      const storage = yield* StorageService
      const audit = yield* AuditService

      // 1. AuthzService 鉴权并将命中策略写入 WideEvent
      const wideEvent = createWideEventCollector({
        kind: 'http',
        traceId: 'trace-authz-1',
        startedAtMs: 1_000,
      })
      yield* withWideEvent(
        wideEvent,
        authz.authorize({
          principal: { id: 'u1', isSuperAdmin: true, roles: [] },
          action: 'dict:write',
          resource: { id: 'd1', resourceType: 'dict' },
        }),
      )
      const denial = yield* withWideEvent(
        wideEvent,
        Effect.flip(
          authz.authorize({
            principal: { id: 'u1', isSuperAdmin: false, roles: [] },
            action: 'dict:write',
            resource: { id: 'd1', resourceType: 'dict' },
          }),
        ),
      )
      assert.strictEqual(denial.code, 'FORBIDDEN')
      assert.strictEqual(wideEvent.finalize(1_010).cedarPolicy, 'permit_super_admin,default_deny')
      assert.strictEqual(yield* authz.invalidatePolicyCache(), 1)

      // 2. Cap.js 官方 PoW 闭环：签发 -> 求解 -> 兑换一次性 token -> 核销 -> 二次重放拦截
      assert.strictEqual(captcha.provider, 'cap')
      const challenge = yield* captcha.createChallenge('admin-login')
      if (challenge.provider !== 'cap') {
        throw new Error('期望 Cap.js 生产态签发官方挑战')
      }
      const solutions = solveCapChallenge(challenge)
      const redeemed = yield* captcha.redeemChallenge({
        token: challenge.token,
        solutions,
      })
      assert.isTrue(redeemed.success)
      assert.isString(redeemed.token)

      const replayRedeem = yield* captcha.redeemChallenge({
        token: challenge.token,
        solutions,
      })
      assert.isFalse(replayRedeem.success)

      const verifyToken = redeemed.token ?? ''
      yield* captcha.verifyToken({ scene: 'admin-login', token: verifyToken })
      const replayExit = yield* Effect.exit(
        captcha.verifyToken({ scene: 'admin-login', token: verifyToken }),
      )
      assert.isTrue(Exit.isFailure(replayExit))

      // 3. StorageService 双预签名 URL（上传锁 Content-Type/Length + 私有下载）
      const upload = yield* storage.presignUpload({
        mimeType: 'application/pdf',
        sizeBytes: 1024,
      })
      assert.isTrue(upload.objectKey.startsWith('uploads/'))
      assert.strictEqual(upload.headers['content-type'], 'application/pdf')
      const download = yield* storage.presignDownload({
        objectKey: upload.objectKey,
        filename: '账单.pdf',
      })
      assert.isTrue(download.downloadUrl.includes(upload.objectKey))

      // 3.1 服务端直写导入文件后可按对象键读回原始字节，缺失键返回 null
      const putImport = yield* storage.putObject({
        prefix: 'imports',
        mimeType: 'text/csv',
        body: new Uint8Array([0x61, 0x2c, 0x62]),
      })
      const fetched = yield* storage.getObject(putImport.objectKey)
      assert.deepStrictEqual(fetched && Array.from(fetched), [0x61, 0x2c, 0x62])
      const missingObject = yield* storage.getObject(
        'imports/2026/01/01/0195b4e2-0000-7000-8000-00000000ffff',
      )
      assert.isNull(missingObject)

      // 3.2 getObject 传入 maxBytes 时，超出上限的对象必须以 422 拒绝
      const oversizedExit = yield* Effect.exit(
        storage.getObject(putImport.objectKey, { maxBytes: 1 }),
      )
      if (Exit.isSuccess(oversizedExit)) {
        throw new Error('期望超大对象读取返回 422')
      }
      const oversizedErr = Cause.squash(oversizedExit.cause) as { code: string; status: number }
      assert.strictEqual(oversizedErr.code, 'UNPROCESSABLE_ENTITY')
      assert.strictEqual(oversizedErr.status, 422)

      // 5. AuditService 写入真实 PGlite audit_logs
      yield* harness.runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* Effect.provideService(
            audit.record('dict_type', {
              action: 'dict:create',
              resourceId: 'd1',
              afterSnapshot: { code: 'order_status' },
            }),
            CurrentRequestContext,
            {
              traceId: 'trace-audit-1',
              ipAddress: '127.0.0.1',
              userAgent: 'vitest',
              authMode: 'cookie',
              sessionId: 's1',
              user: null,
            },
          )
          const rows = yield* Effect.promise(() =>
            harness.pg.query<{ trace_id: string }>('SELECT trace_id FROM audit_logs'),
          )
          assert.deepStrictEqual(
            rows.rows.map((r) => r.trace_id),
            ['trace-audit-1'],
          )
        }),
      )
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          AuthzService.layer.pipe(Layer.provide(redisLayerStub())),
          CaptchaService.layerCap({
            count: 2,
            size: 8,
            difficulty: 1,
          }).pipe(Layer.provide(redisLayerStub())),
          storageLayerStub(),
          AuditService.layerLive.pipe(Layer.provideMerge(harness.dbLayer)),
        ),
      ),
    ),
  )

  it.effect('AuthService.layerLive 通过单条主库查询读取会话和用户，撤销后立即失效', () => {
    const testEnv = parseEnv({
      NODE_ENV: 'development',
      APP_ROLE: 'all',
      APP_PORT: '3000',
      APP_HOST: '127.0.0.1',
      APP_TRUST_PROXY: 'loopback',
      APP_PUBLIC_URL: 'http://localhost:3000',
      ADMIN_ORIGIN: 'http://localhost:5173',
      DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
      DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
      REDIS_URL: 'redis://localhost:6379/0',
      BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:3000',
      S3_ENDPOINT: 'http://localhost:9000',
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'verluma-private',
      S3_ACCESS_KEY_ID: 'minioadmin',
      S3_SECRET_ACCESS_KEY: 'minioadmin',
      S3_FORCE_PATH_STYLE: 'true',
      CAPTCHA_PROVIDER: 'stub',
      HATCHET_PROVIDER: 'stub',
      HATCHET_CLIENT_TOKEN: '',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      OTEL_SERVICE_NAME: 'verluma-api',
      LOG_LEVEL: 'info',
    })

    const authLayer = AuthService.layerLive(testEnv).pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.dbLayer,
          SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          redisLayerStub(),
        ),
      ),
    )

    return Effect.gen(function* () {
      const auth = yield* AuthService
      const passwordHash = yield* Effect.promise(() => hashPassword('Pass!123456'))

      const insertedUser = yield* Effect.promise(() =>
        harness.pg.query<{ id: string }>(
          `INSERT INTO "user" (name, email, username, email_verified, status, is_super_admin)
             VALUES ('数据库会话用户', 'pg-session@verluma.dev', 'pg-session', true, 'active', false)
             RETURNING id`,
        ),
      )
      const userId = insertedUser.rows[0]?.id ?? ''
      yield* Effect.promise(() =>
        harness.pg.query(
          `INSERT INTO "account" (account_id, provider_id, user_id, password)
             VALUES ($1, 'credential', $2, $3)`,
          [userId, userId, passwordHash],
        ),
      )

      const signInRes = yield* Effect.promise(() =>
        auth.handler(
          new Request('http://localhost:3000/api/auth/sign-in/username', {
            method: 'POST',
            headers: {
              origin: 'http://localhost:3000',
              'content-type': 'application/json',
              'x-captcha-token': 'stub-captcha-token',
            },
            body: JSON.stringify({ username: 'pg-session', password: 'Pass!123456' }),
          }),
        ),
      )
      assert.strictEqual(signInRes.status, 200)
      const token = signInRes.headers.get('set-auth-token') ?? ''
      assert.isAbove(token.length, 0)

      // 统计 Better Auth getSession 实际打到 PGlite 的 SQL 次数
      const executedSql: string[] = []
      const originalQuery = harness.pg.query.bind(harness.pg)
      const spiedQuery: typeof harness.pg.query = ((
        queryText: string,
        ...rest: readonly unknown[]
      ) => {
        executedSql.push(queryText)
        return (originalQuery as (...args: readonly unknown[]) => unknown)(queryText, ...rest)
      }) as typeof harness.pg.query
      harness.pg.query = spiedQuery

      const resolved = yield* auth
        .getSessionBearerOnly(new Headers({ authorization: `Bearer ${token}` }))
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              harness.pg.query = originalQuery
            }),
          ),
        )

      assert.isString(resolved?.sessionId)
      assert.strictEqual(resolved?.userId, userId)
      assert.strictEqual(resolved?.email, 'pg-session@verluma.dev')
      assert.strictEqual(resolved?.name, '数据库会话用户')
      assert.isString(resolved?.expiresAt)
      assert.lengthOf(executedSql, 1)
      assert.match(executedSql[0]!, /"session"/)
      assert.match(executedSql[0]!, /"user"/)
      yield* Effect.promise(() =>
        harness.pg.query('DELETE FROM "session" WHERE id = $1', [resolved!.sessionId]),
      )
      assert.isNull(
        yield* auth.getSessionBearerOnly(new Headers({ authorization: `Bearer ${token}` })),
      )
    }).pipe(
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      Effect.provide(authLayer),
    )
  })
})
