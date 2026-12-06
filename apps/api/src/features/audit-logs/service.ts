import { Effect, Option } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { LogArchiveService, type LogArchiveCategory } from '#infra/log-archive.layer'
import { LogDrainService } from '#infra/log-drain.layer'
import {
  toAuditSecurityLogEvent,
  toLoginSecurityLogEvent,
  type SecurityLogEvent,
  type SecurityLogSource,
} from '#infra/security-log-event'
import { currentInstant } from '#shared/current-instant'
import { assertDataScopeAccess } from '#shared/data-scope'
import { appError, type AppError } from '#shared/errors'
import { LOG_RETENTION_KEYS } from '#shared/log-retention'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import {
  buildOffsetPage,
  type ListAuditLogsInput,
  type ListLoginLogsInput,
} from '@verluma/contract'

import { parseAiConversationRetentionDays } from '../params/logic.ts'
import { parseRetentionDays, toAuditLog, toLoginLog } from './logic.ts'
import {
  AI_RETENTION_KEY,
  deleteAuditLogsByIdsRepo,
  deleteExpiredAuditLogsBatchRepo,
  deleteExpiredLoginLogsBatchRepo,
  deleteLoginLogsByIdsRepo,
  findAuditLogByIdRepo,
  listAuditLogsRepo,
  listLoginLogsRepo,
  readLogRetentionDaysRepo,
  selectExpiredAuditLogsBatchRepo,
  selectExpiredLoginLogsBatchRepo,
} from './repo.ts'

/** 单批删除行数上限 */
const CLEANUP_BATCH_LIMIT = 1_000
/** 单个清理周期内单表最多处理批次数（20 × 1000 = 20000 行） */
const CLEANUP_MAX_BATCHES = 20
const MS_PER_DAY = 86_400_000

export const listAuditLogs = Effect.fn('auditLogs.list')(function* (input: ListAuditLogsInput) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listAuditLogsRepo(input, resolveDataScope(actor))
  return buildOffsetPage({
    items: rows.map(toAuditLog),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getAuditLogById = Effect.fn('auditLogs.getById')(function* (id: string) {
  const actor = yield* CurrentActor
  const row = yield* findAuditLogByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '审计日志' })
  }
  yield* assertDataScopeAccess(actor, {
    resourceLabel: '审计日志',
    departmentId: row.departmentId,
    ownerId: row.actorId,
  })
  return toAuditLog(row)
})

export const listLoginLogs = Effect.fn('auditLogs.listLoginLogs')(function* (
  input: ListLoginLogsInput,
) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listLoginLogsRepo(input, resolveDataScope(actor))
  return buildOffsetPage({
    items: rows.map(toLoginLog),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

/**
 * 按批删除单表过期日志：每批最多 `CLEANUP_BATCH_LIMIT` 行，
 * 当某批删除行数不足批上限或已达最大批次时提前收敛，避免长事务与锁表。
 */
function drainExpired<R>(
  cutoff: Temporal.Instant,
  deleteBatch: (cutoff: Temporal.Instant, batchLimit: number) => Effect.Effect<number, AppError, R>,
): Effect.Effect<number, AppError, R> {
  return Effect.gen(function* () {
    let total = 0
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
      const deleted = yield* deleteBatch(cutoff, CLEANUP_BATCH_LIMIT)
      total += deleted
      if (deleted < CLEANUP_BATCH_LIMIT) {
        break
      }
    }
    return total
  })
}

/** 清理按表顺序执行，每一批的归档回执决定该批能否删除。 */
export const cleanupExpiredLogs = Effect.fn('auditLogs.cleanupRetention')(function* () {
  const retentionRows = yield* readLogRetentionDaysRepo()
  const retentionMap = new Map(retentionRows.map((row) => [row.key, row]))
  const auditRetentionDays = parseRetentionDays(retentionMap.get(LOG_RETENTION_KEYS.audit))
  const loginRetentionDays = parseRetentionDays(retentionMap.get(LOG_RETENTION_KEYS.login))
  const aiRetentionDays = parseAiConversationRetentionDays(
    retentionMap.get(AI_RETENTION_KEY)?.value,
  )

  const now = yield* currentInstant
  const aiCutoff =
    auditRetentionDays !== null && aiRetentionDays > auditRetentionDays
      ? now.subtract({ hours: aiRetentionDays * 24 })
      : undefined
  const maybeArchive = yield* Effect.serviceOption(LogArchiveService)
  const maybeDrain = yield* Effect.serviceOption(LogDrainService)
  const source = Option.isSome(maybeDrain)
    ? maybeDrain.value.source
    : { service: 'verluma-api', environment: 'unknown' }
  const archivedLocations: string[] = []

  const cleanupTable = Effect.fnUntraced(function* <Row extends { id: string }, R>(options: {
    category: LogArchiveCategory
    retentionDays: number | null
    deleteExpired: (cutoff: Temporal.Instant, limit: number) => Effect.Effect<number, AppError, R>
    selectExpired: (cutoff: Temporal.Instant, limit: number) => Effect.Effect<Row[], AppError, R>
    toEvent: (row: Row, source: SecurityLogSource) => SecurityLogEvent
    deleteByIds: (ids: readonly string[]) => Effect.Effect<number, AppError, R>
  }) {
    if (options.retentionDays === null) {
      yield* Effect.logWarning('日志保留天数配置无效，已跳过该表清理', {
        category: options.category,
      })
      return { deleted: 0, archived: 0 }
    }
    const cutoff = Temporal.Instant.fromEpochMilliseconds(
      now.epochMilliseconds - options.retentionDays * MS_PER_DAY,
    )
    if (Option.isNone(maybeArchive) || !maybeArchive.value.enabled) {
      return { deleted: yield* drainExpired(cutoff, options.deleteExpired), archived: 0 }
    }

    let archived = 0
    let deleted = 0
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
      const rows = yield* options.selectExpired(cutoff, CLEANUP_BATCH_LIMIT)
      if (rows.length === 0) {
        break
      }

      const receipt = yield* maybeArchive.value.archiveBatch({
        category: options.category,
        records: rows.map((row) => ({ ...options.toEvent(row, source) })),
        archivedAt: now,
      })
      if (receipt === null || receipt.recordCount !== rows.length) {
        return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
          why: '归档回执未确认完整批次',
        })
      }

      deleted += yield* options.deleteByIds(rows.map((row) => row.id))
      archived += receipt.recordCount
      archivedLocations.push(receipt.location)
      if (rows.length < CLEANUP_BATCH_LIMIT) {
        break
      }
    }
    return { deleted, archived }
  })

  const audit = yield* cleanupTable({
    category: 'audit-logs',
    retentionDays: auditRetentionDays,
    deleteExpired: (cutoff, limit) => deleteExpiredAuditLogsBatchRepo(cutoff, limit, aiCutoff),
    selectExpired: (cutoff, limit) => selectExpiredAuditLogsBatchRepo(cutoff, limit, aiCutoff),
    toEvent: ({ row, aiExecutionIds }, source) =>
      toAuditSecurityLogEvent(row, source, aiExecutionIds),
    deleteByIds: (ids) => deleteAuditLogsByIdsRepo(ids, aiCutoff),
  })
  const login = yield* cleanupTable({
    category: 'login-logs',
    retentionDays: loginRetentionDays,
    deleteExpired: deleteExpiredLoginLogsBatchRepo,
    selectExpired: selectExpiredLoginLogsBatchRepo,
    toEvent: toLoginSecurityLogEvent,
    deleteByIds: deleteLoginLogsByIdsRepo,
  })

  const summary = {
    auditDeletedCount: audit.deleted,
    loginDeletedCount: login.deleted,
    auditRetentionDays,
    loginRetentionDays,
    auditArchivedCount: audit.archived,
    loginArchivedCount: login.archived,
    archivedLocations,
  }
  if (audit.deleted + login.deleted > 0) {
    const maybeAudit = yield* Effect.serviceOption(AuditService)
    if (Option.isSome(maybeAudit)) {
      yield* maybeAudit.value
        .record('audit_log', { action: 'audit:cleanup', afterSnapshot: summary })
        .pipe(Effect.ignore)
    }
  }

  return summary
})
