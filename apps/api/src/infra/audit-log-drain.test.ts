import { randomUUID } from 'node:crypto'

import { describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll, vi } from 'vitest'

import { currentInstant } from '#shared/current-instant'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  captchaLayerStub,
  hatchetLayerStub,
  logDrainLayerStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import { auditLogs, loginLogs } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { buildCoreAppLayer, createDefaultLogDrainAdapters } from '../composition/layers.ts'
import { revokeUserSession } from '../features/users/service.ts'
import { AuditService } from './audit.layer.ts'
import { AuthService } from './auth.layer.ts'
import { DbService } from './db.layer.ts'
import { parseEnv } from './env.ts'
import { LogArchiveService, type LogArchiveAdapter } from './log-archive.layer.ts'
import { LogDrainService, type LogDrainAdapter } from './log-drain.layer.ts'
import { RedisService } from './redis.layer.ts'
import type { SecurityLogEvent } from './security-log-event.ts'
import { SessionStoreService } from './session-store.ts'

const origin = 'http://localhost:3000'
const env = parseEnv({
  NODE_ENV: 'test',
  APP_PUBLIC_URL: origin,
  ADMIN_ORIGIN: origin,
  DATABASE_URL: 'postgres://localhost/verluma',
  DATABASE_MIGRATE_URL: 'postgres://localhost/verluma',
  REDIS_URL: 'redis://localhost:6379',
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'test',
  S3_SECRET_ACCESS_KEY: 'test',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  OTEL_SERVICE_NAME: 'log-drain-test',
})
const source = { service: env.OTEL_SERVICE_NAME, environment: env.NODE_ENV }
const admin: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: null,
  name: '测试管理员',
  departmentId: SEED_IDS.deptHq,
  isSuperAdmin: true,
  isDisabled: false,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

describe('安全日志写入与外发', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
    return harness.close
  })

  it.effect('事务提交后才外发审计事件，事件 ID 与时间来自实际写入行', ({ expect }) =>
    Effect.gen(function* () {
      const captured: SecurityLogEvent[] = []
      const drain = logDrainLayerStub(captured, source)
      const layer = AuditService.layerLive.pipe(Layer.provideMerge([harness.dbLayer, drain]))

      yield* Effect.gen(function* () {
        const db = yield* DbService
        const audit = yield* AuditService
        const roleId = randomUUID()
        const id = yield* db.withTransaction(
          Effect.gen(function* () {
            const id = yield* audit.record('role', { action: 'role:update', resourceId: roleId })
            expect(captured).toEqual([])
            return id
          }),
        )
        const [row] = yield* db.use((d) => d.select().from(auditLogs).where(eq(auditLogs.id, id)))
        expect(captured).toMatchObject([
          {
            category: 'audit',
            eventId: id,
            occurredAt: row?.createdAt.toString(),
            action: 'role:update',
            target: { type: 'role', id: roleId },
            source,
          },
        ])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.effect('事务回滚时取消审计日志和外发', ({ expect }) =>
    Effect.gen(function* () {
      const captured: SecurityLogEvent[] = []
      const drain = logDrainLayerStub(captured, source)
      const layer = AuditService.layerLive.pipe(Layer.provideMerge([harness.dbLayer, drain]))

      yield* Effect.gen(function* () {
        const db = yield* DbService
        const audit = yield* AuditService
        const roleId = randomUUID()
        const rollback = new Error('测试回滚')
        const failure = yield* db
          .withTransaction(
            audit
              .record('role', { action: 'role:update', resourceId: roleId })
              .pipe(Effect.andThen(Effect.fail(rollback))),
          )
          .pipe(Effect.flip)
        expect(failure).toBe(rollback)
        expect(captured).toEqual([])
        const rows = yield* db.use((d) =>
          d.select().from(auditLogs).where(eq(auditLogs.resourceId, roleId)),
        )
        expect(rows).toEqual([])
      }).pipe(Effect.provide(layer))
    }),
  )

  it('默认关闭时无需外发适配器', ({ expect }) => {
    expect(createDefaultLogDrainAdapters(env)).toEqual([])
  })

  it.effect('按 stdout 模式将落库审计事件写成一行 JSON', ({ expect }) =>
    Effect.gen(function* () {
      const adapters = createDefaultLogDrainAdapters({ ...env, LOG_DRAIN_MODE: 'stdout' })
      expect(adapters.map((adapter) => adapter.name)).toEqual(['stdout'])
      const drain = LogDrainService.layerLive({ adapters, source })
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      yield* Effect.gen(function* () {
        const audit = yield* AuditService
        const id = yield* audit.record('role', { action: 'role:update' })
        expect(stdout).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(new RegExp(`^\\{[^\\n]*"eventId":"${id}"[^\\n]*\\}\\n$`)),
        )
      }).pipe(
        Effect.provide(AuditService.layerLive.pipe(Layer.provide([harness.dbLayer, drain]))),
        Effect.ensuring(Effect.sync(() => stdout.mockRestore())),
      )
    }),
  )

  it.effect('组合根叠加自定义与 HTTP 外发，提交强退后投递审计和登录事件', ({ expect }) =>
    Effect.gen(function* () {
      const dbLayer = vi.spyOn(DbService, 'layerPostgres').mockReturnValue(harness.dbLayer)
      const redisLayer = vi.spyOn(RedisService, 'layerLive').mockReturnValue(redisLayerStub())
      const fetchLog = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response(null, { status: 204 }))
      const deliver = vi.fn<LogDrainAdapter['deliver']>(() => Effect.void)
      const receipt = { location: 'custom://archive', recordCount: 1, sizeBytes: 10 }
      const archiveBatch = vi.fn<LogArchiveAdapter['archiveBatch']>(() => Effect.succeed(receipt))
      const url = 'https://logs.example.test/ingest'

      yield* Effect.gen(function* () {
        const db = yield* DbService
        const auth = yield* AuthService
        const drain = yield* LogDrainService
        const archive = yield* LogArchiveService
        const sessionStore = yield* SessionStoreService
        expect(drain.enabled).toBe(true)
        expect(drain.source).toEqual(source)

        const response = yield* Effect.promise(() =>
          auth.handler(
            new Request(`${origin}/api/auth/sign-in/username`, {
              method: 'POST',
              headers: {
                origin,
                'content-type': 'application/json',
                'x-captcha-token': 'stub-captcha-token',
                'x-trace-id': 'drain-sign-in',
              },
              body: JSON.stringify({ username: 'member', password: 'VerlumaMember!2026' }),
            }),
          ),
        )
        expect(response.status).toBe(200)
        expect(deliver).toHaveBeenCalledExactlyOnceWith([
          expect.objectContaining({
            category: 'login',
            action: 'login_success',
            traceId: 'drain-sign-in',
          }),
        ])
        const [record] = yield* sessionStore.listUserSessions(SEED_IDS.userMember)
        const sessionId = record!.session.id
        deliver.mockClear()
        fetchLog.mockClear()

        const revoked = yield* db.withTransaction(
          Effect.gen(function* () {
            const result = yield* revokeUserSession({ id: SEED_IDS.userMember, sessionId })
            expect(deliver).not.toHaveBeenCalled()
            expect(fetchLog).not.toHaveBeenCalled()
            return result
          }),
        )
        expect(revoked).toEqual({ id: sessionId, revoked: true })

        const [auditRow] = yield* db.use((d) =>
          d.select().from(auditLogs).where(eq(auditLogs.resourceId, SEED_IDS.userMember)),
        )
        const [loginRow] = yield* db.use((d) =>
          d.select().from(loginLogs).where(eq(loginLogs.traceId, 'drain-revoke')),
        )
        expect(deliver.mock.calls).toMatchObject([
          [[{ category: 'audit', action: 'user:revoke-session', eventId: auditRow?.id, source }]],
          [[{ category: 'login', action: 'session_revoked', eventId: loginRow?.id, source }]],
        ])
        expect(fetchLog.mock.calls).toEqual(
          deliver.mock.calls.map(([events]) => [
            url,
            expect.objectContaining({
              method: 'POST',
              headers: new Headers({
                'Content-Type': 'application/x-ndjson',
                Authorization: 'Bearer test-token',
              }),
              body: `${JSON.stringify(events[0])}\n`,
            }),
          ]),
        )

        const batch = {
          category: 'audit-logs' as const,
          records: [{ id: auditRow?.id }],
          archivedAt: yield* currentInstant,
        }
        expect(yield* archive.archiveBatch(batch)).toEqual(receipt)
        expect(archiveBatch).toHaveBeenCalledExactlyOnceWith(batch)
      }).pipe(
        Effect.provideService(CurrentActor, admin),
        Effect.provideService(CurrentRequestContext, {
          traceId: 'drain-revoke',
          ipAddress: null,
          userAgent: null,
          authMode: 'cookie',
          sessionId: null,
          user: admin,
        }),
        Effect.provide(
          buildCoreAppLayer(
            {
              ...env,
              LOG_DRAIN_MODE: 'http',
              LOG_DRAIN_HTTP_URL: url,
              LOG_DRAIN_HTTP_TOKEN: 'test-token',
              LOG_ARCHIVE_ENABLED: true,
            },
            {
              logDrainAdapters: [{ name: 'custom-drain', deliver }],
              logArchiveAdapter: { name: 'custom-archive', archiveBatch },
              hatchetLayer: hatchetLayerStub(),
              captchaLayer: captchaLayerStub(),
              storageLayer: storageLayerStub(),
            },
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            fetchLog.mockRestore()
            redisLayer.mockRestore()
            dbLayer.mockRestore()
          }),
        ),
      )
    }),
  )
})
