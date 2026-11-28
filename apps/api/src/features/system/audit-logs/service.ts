import { Clock, Effect, Option } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { assertDataScopeAccess } from '#shared/data-scope'
import { appError, type AppError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import {
  buildOffsetPage,
  type ListAuditLogsInput,
  type ListLoginLogsInput,
} from '@verluma/contract'

import { parseRetentionDays, toAuditLog, toLoginLog } from './logic.ts'
import {
  deleteExpiredAuditLogsBatchRepo,
  deleteExpiredLoginLogsBatchRepo,
  findAuditLogByIdRepo,
  listAuditLogsRepo,
  listLoginLogsRepo,
  readLogRetentionDaysRepo,
} from './repo.ts'

/** 单批删除行数上限 */
const CLEANUP_BATCH_LIMIT = 1_000
/** 单个清理周期内单表最多处理批次数（20 × 1000 = 20000 行） */
const CLEANUP_MAX_BATCHES = 20
/** 保留天数参数键 */
const AUDIT_RETENTION_KEY = 'sys.audit_log_retention_days'
const LOGIN_RETENTION_KEY = 'sys.login_log_retention_days'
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

/**
 * 日志保留清理定时任务：读取系统参数中的保留天数，分批删除过期 `audit_logs` 与 `login_logs`。
 * 返回各表删除行数与实际生效的保留天数，供宽事件观测。
 */
export const cleanupExpiredLogs = Effect.fn('auditLogs.cleanupRetention')(function* () {
  const retentionRows = yield* readLogRetentionDaysRepo()
  const retentionMap = new Map(retentionRows.map((row) => [row.key, row.value]))
  const auditRetentionDays = parseRetentionDays(retentionMap.get(AUDIT_RETENTION_KEY))
  const loginRetentionDays = parseRetentionDays(retentionMap.get(LOGIN_RETENTION_KEY))

  const nowMs = yield* Clock.currentTimeMillis
  const auditCutoff = Temporal.Instant.fromEpochMilliseconds(
    nowMs - auditRetentionDays * MS_PER_DAY,
  )
  const loginCutoff = Temporal.Instant.fromEpochMilliseconds(
    nowMs - loginRetentionDays * MS_PER_DAY,
  )

  const auditDeletedCount = yield* drainExpired(auditCutoff, deleteExpiredAuditLogsBatchRepo)
  const loginDeletedCount = yield* drainExpired(loginCutoff, deleteExpiredLoginLogsBatchRepo)

  // 仅在确有删除时补写一条审计摘要，供运维追溯清理范围；审计服务缺失或写入失败均不影响清理结果
  if (auditDeletedCount + loginDeletedCount > 0) {
    const maybeAudit = yield* Effect.serviceOption(AuditService)
    if (Option.isSome(maybeAudit)) {
      yield* maybeAudit.value
        .record({
          action: 'audit:cleanup',
          resourceType: 'audit_log',
          afterSnapshot: {
            auditDeletedCount,
            loginDeletedCount,
            auditRetentionDays,
            loginRetentionDays,
          },
        })
        .pipe(Effect.ignore)
    }
  }

  return { auditDeletedCount, loginDeletedCount, auditRetentionDays, loginRetentionDays }
})
