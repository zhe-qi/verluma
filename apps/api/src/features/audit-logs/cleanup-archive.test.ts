import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { assert, it } from '@effect/vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer, Logger } from 'effect'
import { beforeAll, beforeEach } from 'vitest'

import { type AuditLogInput } from '#infra/audit.layer'
import { CurrentTx } from '#infra/db.layer'
import { LogArchiveService, type LogArchiveAdapter } from '#infra/log-archive.layer'
import { LogDrainService } from '#infra/log-drain.layer'
import { StorageService } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, storageLayerStub } from '#testing/stubs/index'
import {
  aiConversations,
  aiToolExecutionAuditLogs,
  aiToolExecutions,
  auditLogs,
  loginLogs,
  params,
  users,
} from '@verluma/db/schema'

import { createParam } from '../params/service.ts'
import { cleanupExpiredLogs } from './service.ts'

const decompress = promisify(gunzip)
const source = { service: '清理任务', environment: 'test' }
let harness: PgliteTestHarness

beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return harness.close
})
beforeEach(async () => {
  await harness.pg.exec('DELETE FROM audit_logs; DELETE FROM login_logs; DELETE FROM params')
})

const seedLogs = Effect.fnUntraced(function* (days = 90) {
  const now = yield* currentInstant
  const cutoff = now.subtract({ hours: days * 24 })
  const expired = cutoff.subtract({ seconds: 1 })
  const audit = {
    id: randomUUID(),
    actorName: '测试管理员',
    action: 'role:update',
    resourceType: 'role',
    resourceId: 'role-1',
    traceId: 'trace-audit',
    ipAddress: '192.0.2.1',
    userAgent: 'audit-agent',
    beforeSnapshot: { active: false },
    afterSnapshot: { active: true },
    createdAt: expired,
  }
  const login = {
    id: randomUUID(),
    username: 'test-user',
    userName: '测试用户',
    eventType: 'login_failed',
    status: 'failed',
    failureReason: '密码错误',
    traceId: 'trace-login',
    ipAddress: '192.0.2.2',
    userAgent: 'login-agent',
    createdAt: expired,
  } as const
  const keptAuditId = randomUUID()
  const keptLoginId = randomUUID()
  const db = drizzle({ client: harness.pg })
  yield* Effect.promise(async () => {
    await db.insert(auditLogs).values([audit, { ...audit, id: keptAuditId, createdAt: cutoff }])
    await db.insert(loginLogs).values([login, { ...login, id: keptLoginId, createdAt: cutoff }])
  })
  return { audit, login, keptAuditId, keptLoginId }
})

const assertRemaining = Effect.fnUntraced(function* (auditIds: string[], loginIds: string[]) {
  const db = drizzle({ client: harness.pg })
  const audit = yield* Effect.promise(() => db.select({ id: auditLogs.id }).from(auditLogs))
  const login = yield* Effect.promise(() => db.select({ id: loginLogs.id }).from(loginLogs))
  assert.sameMembers(
    audit.map((row) => row.id),
    auditIds,
  )
  assert.sameMembers(
    login.map((row) => row.id),
    loginIds,
  )
})

const readArchive = Effect.fnUntraced(function* (location: string) {
  const storage = yield* StorageService
  const bytes = yield* storage.getObject(location)
  assert.isNotNull(bytes)
  const data = yield* Effect.promise(() => decompress(bytes))
  return data
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line): unknown => JSON.parse(line))
})

it.effect('S3 回执可读出过期日志的完整 5W 事件，恰在保留边界的日志继续保留', () => {
  const summaries: AuditLogInput[] = []
  return Effect.gen(function* () {
    const { audit, login, keptAuditId, keptLoginId } = yield* seedLogs()
    const result = yield* cleanupExpiredLogs()
    const [auditLocation, loginLocation] = result.archivedLocations
    assert(auditLocation !== undefined && loginLocation !== undefined)
    assert.match(auditLocation, /^archives\/audit-logs\/.+\.jsonl\.gz$/)
    assert.match(loginLocation, /^archives\/login-logs\/.+\.jsonl\.gz$/)
    assert.deepEqual(result, {
      auditDeletedCount: 1,
      loginDeletedCount: 1,
      auditRetentionDays: 90,
      loginRetentionDays: 90,
      auditArchivedCount: 1,
      loginArchivedCount: 1,
      archivedLocations: [auditLocation, loginLocation],
    })
    assert.deepEqual(summaries, [
      { resourceType: 'audit_log', action: 'audit:cleanup', afterSnapshot: result },
    ])
    assert.deepEqual(yield* readArchive(auditLocation), [
      {
        schemaVersion: '1.0',
        category: 'audit',
        eventId: audit.id,
        occurredAt: audit.createdAt.toString(),
        traceId: audit.traceId,
        actor: { id: null, name: audit.actorName, departmentId: null },
        action: audit.action,
        outcome: 'success',
        target: { type: audit.resourceType, id: audit.resourceId },
        context: { ipAddress: audit.ipAddress, userAgent: audit.userAgent },
        changes: { before: audit.beforeSnapshot, after: audit.afterSnapshot },
        source,
      },
    ])
    assert.deepEqual(yield* readArchive(loginLocation), [
      {
        schemaVersion: '1.0',
        category: 'login',
        eventId: login.id,
        occurredAt: login.createdAt.toString(),
        traceId: login.traceId,
        actor: { id: null, name: login.userName, username: login.username, departmentId: null },
        action: login.eventType,
        outcome: login.status,
        context: {
          ipAddress: login.ipAddress,
          userAgent: login.userAgent,
          failureReason: login.failureReason,
        },
        source,
      },
    ])
    yield* assertRemaining([keptAuditId], [keptLoginId])
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        harness.dbLayer,
        auditLayerStub(summaries),
        LogDrainService.layerNoop(source),
        LogArchiveService.layerS3.pipe(Layer.provideMerge(storageLayerStub())),
      ),
    ),
  )
})

it.effect('保存的 365 天配置按精确截止时间清理，损坏的登录日志配置跳过整表', () =>
  Effect.gen(function* () {
    const { login, keptAuditId, keptLoginId } = yield* seedLogs(365)
    yield* createParam({
      key: 'sys.audit_log_retention_days',
      name: '审计日志保留天数',
      value: '365',
      valueType: 'number',
      isPublic: false,
      isReadonly: false,
    })
    const db = drizzle({ client: harness.pg })
    yield* Effect.promise(() =>
      db.insert(params).values({
        key: 'sys.login_log_retention_days',
        name: '登录日志保留天数',
        value: '365.0',
        valueType: 'number',
      }),
    )
    const result = yield* cleanupExpiredLogs()
    yield* assertRemaining([keptAuditId], [login.id, keptLoginId])
    assert.include(result, {
      auditRetentionDays: 365,
      auditDeletedCount: 1,
      loginRetentionDays: null,
      loginDeletedCount: 0,
    })
  }).pipe(
    Effect.provide(harness.dbLayer),
    Effect.provide(auditLayerStub()),
    Effect.provideService(CurrentActor, {
      id: randomUUID(),
      name: '管理员',
      email: 'admin@example.test',
      isSuperAdmin: true,
      isDisabled: false,
      departmentId: null,
      dataScope: 'ALL',
      visibleDepartmentIds: [],
      roles: [],
    }),
  ),
)

it.effect('历史配置类型错误时告警并跳过审计归档，登录日志仍按默认期限归档', () =>
  Effect.gen(function* () {
    const { audit, keptAuditId, keptLoginId } = yield* seedLogs()
    const db = drizzle({ client: harness.pg })
    yield* Effect.promise(() =>
      db.insert(params).values({
        key: 'sys.audit_log_retention_days',
        name: '审计日志保留天数',
        value: '7',
        valueType: 'string',
      }),
    )
    const warnings: unknown[] = []
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === 'Warn') {
        warnings.push(message)
      }
    })
    const result = yield* cleanupExpiredLogs().pipe(Effect.provide(Logger.layer([logger])))
    assert.deepEqual(warnings, [
      ['日志保留天数配置无效，已跳过该表清理', { category: 'audit-logs' }],
    ])
    assert.include(result, {
      auditRetentionDays: null,
      auditArchivedCount: 0,
      loginArchivedCount: 1,
    })
    yield* assertRemaining([audit.id, keptAuditId], [keptLoginId])
  }).pipe(
    Effect.provide(harness.dbLayer),
    Effect.provide(LogArchiveService.layerS3.pipe(Layer.provide(storageLayerStub()))),
  ),
)

it.effect('外部归档失败时透传错误，两类日志均保留', () => {
  const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '归档存储不可用' })
  const adapter: LogArchiveAdapter = { name: '故障归档', archiveBatch: () => Effect.fail(failure) }
  return Effect.gen(function* () {
    const { audit, login, keptAuditId, keptLoginId } = yield* seedLogs()
    assert.strictEqual(yield* Effect.flip(cleanupExpiredLogs()), failure)
    yield* assertRemaining([audit.id, keptAuditId], [login.id, keptLoginId])
  }).pipe(Effect.provide(Layer.merge(harness.dbLayer, LogArchiveService.layerAdapter(adapter))))
})

it.effect('关闭归档后直接删除过期日志，归档计数与位置为空', () =>
  Effect.gen(function* () {
    const { keptAuditId, keptLoginId } = yield* seedLogs()
    assert.deepEqual(yield* cleanupExpiredLogs(), {
      auditDeletedCount: 1,
      loginDeletedCount: 1,
      auditRetentionDays: 90,
      loginRetentionDays: 90,
      auditArchivedCount: 0,
      loginArchivedCount: 0,
      archivedLocations: [],
    })
    yield* assertRemaining([keptAuditId], [keptLoginId])
  }).pipe(Effect.provide(Layer.merge(harness.dbLayer, LogArchiveService.layerDisabled))),
)

it.effect('归档保留关联执行单 ID，在线清理保护仍处于更长 AI 保留期的证据', () =>
  Effect.gen(function* () {
    const { audit, keptAuditId, keptLoginId } = yield* seedLogs()
    const activeAuditId = randomUUID()
    const ownerId = randomUUID()
    const activeConversationId = randomUUID()
    const expiredConversationId = randomUUID()
    const activeExecutionId = randomUUID()
    const archivedExecutionIds = [randomUUID(), randomUUID()].sort()
    const now = yield* currentInstant
    const aiCutoff = now.subtract({ hours: 180 * 24 })
    const db = drizzle({ client: harness.pg })
    yield* Effect.promise(async () => {
      await db.insert(params).values({
        key: 'sys.ai_conversation_retention_days',
        name: 'AI 会话保留天数',
        value: '180',
        valueType: 'number',
      })
      await db.insert(users).values({ id: ownerId, name: 'AI 测试用户', username: 'ai-test-user' })
      await db.insert(auditLogs).values({ ...audit, id: activeAuditId })
      const conversation = {
        userId: ownerId,
        title: '测试',
        modelId: 'test',
        egressPolicyId: 'test',
      }
      await db.insert(aiConversations).values([
        { ...conversation, id: activeConversationId, createdAt: aiCutoff },
        {
          ...conversation,
          id: expiredConversationId,
          createdAt: aiCutoff.subtract({ seconds: 1 }),
        },
      ])
      const execution = {
        actorId: ownerId,
        toolName: '测试工具',
        riskTier: 'write',
        requiredPermission: 'role:write',
        argsJson: {},
        approvalStatus: 'approved',
        executionStatus: 'succeeded',
        traceId: 'trace-ai',
      } as const
      await db.insert(aiToolExecutions).values([
        {
          ...execution,
          id: activeExecutionId,
          conversationId: activeConversationId,
          toolCallId: 'active',
        },
        ...archivedExecutionIds.map((id) => ({
          ...execution,
          id,
          conversationId: expiredConversationId,
          toolCallId: id,
        })),
      ])
      await db
        .insert(aiToolExecutionAuditLogs)
        .values([
          { executionId: activeExecutionId, auditLogId: activeAuditId },
          ...archivedExecutionIds.map((executionId) => ({ executionId, auditLogId: audit.id })),
        ])
    })

    const result = yield* cleanupExpiredLogs()
    assert.strictEqual(result.auditDeletedCount, 1)
    const [location] = result.archivedLocations
    assert.isDefined(location)
    const archive = yield* readArchive(location)
    assert.lengthOf(archive, 1)
    assert.deepInclude(archive[0], { eventId: audit.id, aiExecutionIds: archivedExecutionIds })
    assert.strictEqual(
      (yield* cleanupExpiredLogs().pipe(Effect.provide(LogArchiveService.layerDisabled)))
        .auditDeletedCount,
      0,
    )
    yield* assertRemaining([keptAuditId, activeAuditId], [keptLoginId])
    assert.deepEqual(
      yield* Effect.promise(() =>
        db
          .select({
            executionId: aiToolExecutionAuditLogs.executionId,
            auditLogId: aiToolExecutionAuditLogs.auditLogId,
          })
          .from(aiToolExecutionAuditLogs),
      ),
      [{ executionId: activeExecutionId, auditLogId: activeAuditId }],
    )
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        harness.dbLayer,
        LogArchiveService.layerS3.pipe(Layer.provideMerge(storageLayerStub())),
      ),
    ),
  ),
)

it.effect('归档期间新增的过期记录不在回执对应的批次中，两类日志均按原 ID 删除', () =>
  Effect.gen(function* () {
    const { audit, login, keptAuditId, keptLoginId } = yield* seedLogs()
    const lateAuditId = randomUUID()
    const lateLoginId = randomUUID()
    const db = drizzle({ client: harness.pg })
    const adapter: LogArchiveAdapter = {
      name: '归档期间补录',
      archiveBatch: (batch) =>
        Effect.gen(function* () {
          assert.isUndefined(yield* CurrentTx)
          if (batch.category === 'audit-logs') {
            yield* Effect.promise(() => db.insert(auditLogs).values({ ...audit, id: lateAuditId }))
          } else {
            yield* Effect.promise(() => db.insert(loginLogs).values({ ...login, id: lateLoginId }))
          }
          return { location: batch.category, recordCount: batch.records.length, sizeBytes: 0 }
        }),
    }
    yield* cleanupExpiredLogs().pipe(Effect.provide(LogArchiveService.layerAdapter(adapter)))
    yield* assertRemaining([keptAuditId, lateAuditId], [keptLoginId, lateLoginId])
  }).pipe(Effect.provide(harness.dbLayer)),
)

it.effect('回执少计一行时保留整批记录', () =>
  Effect.gen(function* () {
    const { audit, login, keptAuditId, keptLoginId } = yield* seedLogs()
    const error = yield* Effect.flip(cleanupExpiredLogs())
    assert.strictEqual(error.why, '归档回执未确认完整批次')
    yield* assertRemaining([audit.id, keptAuditId], [login.id, keptLoginId])
  }).pipe(
    Effect.provide(
      Layer.merge(
        harness.dbLayer,
        LogArchiveService.layerAdapter({
          name: '部分归档',
          archiveBatch: () => Effect.succeed({ location: 'partial', recordCount: 0, sizeBytes: 0 }),
        }),
      ),
    ),
  ),
)
