import { randomUUID } from 'node:crypto'

import {
  and,
  gt,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  sql,
  or,
  type SQLWrapper,
  type SQL,
} from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { auditLogScopeColumns, loginLogScopeColumns } from '#shared/data-scope/logs'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { appError } from '#shared/errors'
import { requireJobTransition } from '#shared/job-attempt'
import { type ModuleManifest } from '#shared/module-manifest'
import { noPendingWorkflowIntent } from '#shared/outbox-sql'
import {
  keywordFilter,
  requireReturningRow,
  offsetPageOrder,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import { usersListWhere } from '#shared/users-list-filters'
import {
  USER_EXPORT_COLUMNS,
  type UserExportColumn,
  type ExportFileFormat,
  type ExportJobStatus,
  type ExportJobType,
  type ListExportJobsInput,
} from '@verluma/contract'
import { type ExportJobSource } from '@verluma/contract/enums'
import {
  auditLogs,
  dictTypes,
  exportJobs,
  exportRecords,
  exportAttempts,
  loginLogs,
  params,
  resources,
  storageDeleteQueue,
  users,
} from '@verluma/db/schema'

import {
  APPROVED_EXPORT_ATTEMPT_LIMIT,
  EXPORT_ATTEMPT_LIMIT,
  exportJobSourcesFor,
  type ParsedExportFilter,
} from './logic.ts'

const EXPORT_JOB_SORT_COLUMNS = {
  status: exportJobs.status,
  updatedAt: exportJobs.updatedAt,
  createdAt: exportJobs.createdAt,
} as const

// 旧数据可能带微秒，先截到驱动可往返的毫秒精度，再递增以区分每次领取。
function nextExportUpdatedAt(now: Temporal.Instant) {
  return sql`GREATEST(${now.toString()}::timestamptz, date_trunc('milliseconds', ${exportJobs.updatedAt}) + interval '1 millisecond')`
}

export const listExportJobsRepo = Effect.fnUntraced(function* (
  input: ListExportJobsInput,
  access: { readonly actorId: string; readonly isSuperAdmin: boolean },
) {
  const db = yield* DbService
  // 导出任务严格按发起人隔离（仅发起人本人或超级管理员可见），杜绝同部门低权账号查看或下载超管导出产物
  const whereClause = and(
    eq(exportJobs.protocolVersion, 1),
    input.stage ? eq(exportJobs.stage, input.stage) : undefined,
    access.isSuperAdmin && !input.onlyMine ? undefined : eq(exportJobs.ownerId, access.actorId),
    input.jobType ? eq(exportJobs.jobType, input.jobType) : undefined,
    input.status ? eq(exportJobs.status, input.status) : undefined,
  )
  const orderCol = EXPORT_JOB_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const { orderBy, offset } = offsetPageOrder(input, orderCol, exportJobs.id)

  // 窗口与排序只携带主键和排序字段，当页确定后再读取任务快照和配置。
  const entries = yield* db.use((d) => {
    const page = d
      .select({ id: exportJobs.id, totalCount: windowTotalCountSql().as('page_total') })
      .from(exportJobs)
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(input.pageSize)
      .offset(offset)
      .as('page')
    return d
      .select({ row: exportJobs, totalCount: page.totalCount })
      .from(page)
      .innerJoin(exportJobs, eq(exportJobs.id, page.id))
      .orderBy(...orderBy)
  })

  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(exportJobs, whereClause)),
  )
})

export const listA2aExportJobsRepo = Effect.fnUntraced(function* (
  ownerId: string,
  input: {
    readonly limit: number
    readonly id?: string
    readonly status?: ExportJobStatus | null
    readonly updatedSince?: string
    readonly cursor?: { readonly id: string; readonly updatedAt: string }
  },
) {
  const db = yield* DbService
  const whereClause = and(
    eq(exportJobs.protocolVersion, 1),
    eq(exportJobs.ownerId, ownerId),
    eq(exportJobs.jobType, 'dicts'),
    eq(exportJobs.format, 'csv'),
    eq(exportJobs.source, 'a2a'),
    input.id ? eq(exportJobs.id, input.id) : undefined,
    input.status === null
      ? sql`false`
      : input.status
        ? eq(exportJobs.status, input.status)
        : undefined,
    input.updatedSince
      ? gte(exportJobs.updatedAt, Temporal.Instant.from(input.updatedSince))
      : undefined,
  )
  const cursor = input.cursor
  const afterCursor =
    cursor &&
    sql`(${exportJobs.updatedAt}, ${exportJobs.id}) < (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)`
  const { rows, counts } = yield* Effect.all(
    {
      rows: db.use((d) =>
        d
          .select()
          .from(exportJobs)
          .where(and(whereClause, afterCursor))
          .orderBy(desc(exportJobs.updatedAt), desc(exportJobs.id))
          .limit(input.limit + 1),
      ),
      counts: db.use((d) => d.select({ total: count() }).from(exportJobs).where(whereClause)),
    },
    { concurrency: 2 },
  )
  return { rows, total: counts[0]?.total ?? 0 }
})

export const findExportJobByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(exportJobs)
      .where(and(eq(exportJobs.id, id), eq(exportJobs.protocolVersion, 1)))
      .limit(1),
  )
  return rows[0] ?? null
})

export const findExportJobByResourceIdRepo = Effect.fnUntraced(function* (resourceId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(exportJobs)
      .where(and(eq(exportJobs.resourceId, resourceId), eq(exportJobs.protocolVersion, 1)))
      .limit(2),
  )
  return rows.length === 1 ? (rows[0] ?? null) : null
})

export const createExportJobRepo = Effect.fnUntraced(function* (input: {
  readonly ownerId: string
  readonly departmentId: string | null
  readonly jobType: ExportJobType
  readonly format: ExportFileFormat
  readonly filters: Record<string, unknown> | null
  readonly source: ExportJobSource
  readonly policy: Record<string, unknown> & { timeoutMs: number }
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .insert(exportJobs)
      .values({
        ownerId: input.ownerId,
        departmentId: input.departmentId,
        jobType: input.jobType,
        status: 'pending',
        protocolVersion: 1,
        policy: input.policy,
        deadlineAt: now.add({ milliseconds: input.policy.timeoutMs }),
        format: input.format,
        filters: input.filters,
        source: input.source,
        createdBy: input.ownerId,
        updatedBy: input.ownerId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '导出任务')
})

/** 条件原子抢占导出任务（`pending -> running`），防止并发重复生成 */
export const claimExportJobAtomicRepo = Effect.fnUntraced(function* (jobId: string, runId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const attemptId = randomUUID()
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const rows = yield* db.use((d) =>
        d
          .update(exportJobs)
          .set({
            status: 'running',
            attemptId,
            runId,
            attempts: sql`${exportJobs.attempts}+1`,
            updatedAt: nextExportUpdatedAt(now),
          })
          .where(
            and(
              eq(exportJobs.id, jobId),
              eq(exportJobs.protocolVersion, 1),
              gt(exportJobs.deadlineAt, now),
              inArray(exportJobs.stage, ['prepare', 'publish']),
              lt(
                exportJobs.attempts,
                sql`case when ${exportJobs.approvalId} is null then ${EXPORT_ATTEMPT_LIMIT}::int else ${APPROVED_EXPORT_ATTEMPT_LIMIT}::int end`,
              ),
              inArray(exportJobs.status, [...exportJobSourcesFor('running')]),
            ),
          )
          .returning(),
      )
      const job = rows[0]
      if (!job) {
        const [found] = yield* db.use((d) =>
          d
            .select({ version: exportJobs.protocolVersion })
            .from(exportJobs)
            .where(eq(exportJobs.id, jobId))
            .limit(1),
        )
        if (found && found.version !== 1) {
          yield* Effect.logWarning('导出任务协议版本无效，已拒绝执行', {
            jobId,
            code: 'PROTOCOL_MISMATCH',
          })
        }
        return null
      }
      const objectKey = 'exports/scoped/' + job.id + '/' + attemptId
      yield* db.use((d) =>
        d.insert(exportAttempts).values({ id: attemptId, jobId, runId, objectKey, createdAt: now }),
      )
      return { ...job, attemptId, objectKey }
    }),
  )
})

export type ExportRow = typeof exportJobs.$inferSelect

export const lockExportRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [job] = yield* db.use((d) =>
    d
      .select()
      .from(exportJobs)
      .where(and(eq(exportJobs.id, id), eq(exportJobs.protocolVersion, 1)))
      .for('update'),
  )
  if (!job) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  return job
})

// 同一事务的只进游标固定有序投影，逐批核对预算再入库。
const instantText = (column: SQLWrapper) =>
  sql`(rtrim(rtrim(to_char(${column} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),'0'),'.') || 'Z')`
export function exportProjectionSql(
  parsed: ParsedExportFilter,
  scope: DataScopePlan,
  columns: readonly UserExportColumn[],
) {
  const select = (
    table: typeof users | typeof dictTypes | typeof params | typeof auditLogs | typeof loginLogs,
    where: SQL | undefined,
    sort: SQL,
    fields: readonly SQLWrapper[],
  ) => sql`
    jsonb_build_array(${sql.join(
      fields.map((c) => sql`coalesce(${c}::text,'')`),
      sql`,`,
    )}) as cells
    from ${table} where ${where ?? sql`true`} order by ${sort}`
  return match(parsed)
    .with({ kind: 'dicts' }, ({ filter: f }) =>
      select(
        dictTypes,
        and(
          toScopeSql(scope, {}),
          isNull(dictTypes.deletedAt),
          f.status ? eq(dictTypes.status, f.status) : undefined,
          keywordFilter(f.keyword, [dictTypes.code, dictTypes.name]),
        ),
        sql`${dictTypes.sortOrder},${dictTypes.id}`,
        [
          dictTypes.code,
          dictTypes.name,
          dictTypes.status,
          dictTypes.sortOrder,
          instantText(dictTypes.createdAt),
        ],
      ),
    )
    .with({ kind: 'params' }, ({ filter: f }) =>
      select(
        params,
        and(
          toScopeSql(scope, {}),
          f.valueType ? eq(params.valueType, f.valueType) : undefined,
          f.isPublic === undefined ? undefined : eq(params.isPublic, f.isPublic),
          keywordFilter(f.keyword, [params.key, params.name]),
        ),
        sql`${params.key},${params.id}`,
        [
          params.key,
          params.name,
          sql`case when ${params.isPublic} then ${params.value} else '[PRIVATE]' end`,
          params.valueType,
          sql`case when ${params.isPublic} then '是' else '否' end`,
        ],
      ),
    )
    .with({ kind: 'users' }, ({ filter }) =>
      select(
        users,
        usersListWhere(filter, scope),
        sql`${users.createdAt} desc,${users.id}`,
        columns.map((k) => (k === 'createdAt' ? instantText(users.createdAt) : users[k])),
      ),
    )
    .with({ kind: 'audit_logs' }, ({ filter: f }) =>
      select(
        auditLogs,
        and(
          toScopeSql(scope, auditLogScopeColumns),
          f.action ? eq(auditLogs.action, f.action) : undefined,
          f.resourceType ? eq(auditLogs.resourceType, f.resourceType) : undefined,
          f.traceId ? eq(auditLogs.traceId, f.traceId) : undefined,
          keywordFilter(f.keyword, [
            auditLogs.actorName,
            auditLogs.action,
            auditLogs.resourceType,
            auditLogs.resourceId,
          ]),
        ),
        sql`${auditLogs.createdAt} desc,${auditLogs.id}`,
        [
          auditLogs.actorName,
          auditLogs.action,
          auditLogs.resourceType,
          auditLogs.resourceId,
          auditLogs.traceId,
          instantText(auditLogs.createdAt),
        ],
      ),
    )
    .with({ kind: 'login_logs' }, ({ filter: f }) =>
      select(
        loginLogs,
        and(
          toScopeSql(scope, loginLogScopeColumns),
          f.eventType ? eq(loginLogs.eventType, f.eventType) : undefined,
          f.status ? eq(loginLogs.status, f.status) : undefined,
          keywordFilter(f.keyword, [
            loginLogs.username,
            loginLogs.userName,
            loginLogs.ipAddress,
            loginLogs.failureReason,
          ]),
        ),
        sql`${loginLogs.createdAt} desc,${loginLogs.id}`,
        [
          loginLogs.username,
          loginLogs.userName,
          loginLogs.eventType,
          loginLogs.status,
          loginLogs.failureReason,
          loginLogs.ipAddress,
          loginLogs.traceId,
          instantText(loginLogs.createdAt),
        ],
      ),
    )
    .exhaustive()
}

// 游标不跨事务，任一批失败随 SAVEPOINT 或事务回滚关闭。
export const openExportProjectionRepo = Effect.fnUntraced(function* (
  parsed: ParsedExportFilter,
  scope: DataScopePlan,
  maxRows: number,
  columns: readonly UserExportColumn[] = USER_EXPORT_COLUMNS,
) {
  const db = yield* DbService
  yield* db.executeRows(
    sql`declare export_projection no scroll cursor for select ${exportProjectionSql(parsed, scope, columns)} limit ${maxRows + 1}`,
  )
})
export const fetchExportProjectionRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  return yield* db.executeRows<{ cells: string[] }>(sql`fetch forward 512 from export_projection`)
})
export const closeExportProjectionRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  yield* db.executeRows(sql`close export_projection`)
})
export const appendExportProjectionRepo = Effect.fnUntraced(function* (
  jobId: string,
  offset: number,
  rows: readonly { cells: string[] }[],
) {
  const db = yield* DbService
  yield* db.executeRows(sql`insert into ${exportRecords}(job_id,ordinal,cells)
    select ${jobId}::uuid,${offset}::integer + page.n,page.cells
    from jsonb_array_elements(${JSON.stringify(rows.map((row) => row.cells))}::jsonb) with ordinality as page(cells,n)`)
})

export const exportPageRepo = Effect.fnUntraced(function* (jobId: string, after: number) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ ordinal: exportRecords.ordinal, cells: exportRecords.cells })
      .from(exportRecords)
      .where(and(eq(exportRecords.jobId, jobId), gt(exportRecords.ordinal, after)))
      .orderBy(exportRecords.ordinal)
      .limit(256),
  )
})

export const saveSnapshotRepo = Effect.fnUntraced(function* (
  job: ExportRow,
  attemptId: string,
  snapshot: {
    filters: Record<string, unknown>
    headers: string[]
    snapshotDigest: string
    rowCount: number
    snapshotExpiresAt: Temporal.Instant
  },
  approval: boolean,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({
        ...snapshot,
        stage: approval ? 'approval' : 'publish',
        ...(approval
          ? {
              status: 'pending' as const,
              deadlineAt: snapshot.snapshotExpiresAt,
              runId: null,
              attemptId: null,
            }
          : {}),
        updatedAt: nextExportUpdatedAt(now),
      })
      .where(
        and(
          eq(exportJobs.id, job.id),
          eq(exportJobs.status, 'running'),
          eq(exportJobs.attemptId, attemptId),
          gt(exportJobs.deadlineAt, now),
        ),
      )
      .returning(),
  )
  if (approval) {
    yield* endExportAttemptRepo(attemptId, 'approval')
  }
  return yield* requireJobTransition(rows, '导出任务', 'publish', findExportJobByIdRepo(job.id))
})

const endExportAttemptRepo = Effect.fnUntraced(function* (id: string, outcome: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) =>
    d
      .update(exportAttempts)
      .set({ outcome, endedAt: now })
      .where(and(eq(exportAttempts.id, id), isNull(exportAttempts.endedAt))),
  )
})

export const bindFullUserExportRepo = Effect.fnUntraced(function* (input: {
  resubmissionOf: string | null
  instanceId: string
  applicantId: string
  businessId: string
  businessVersion: string
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({ approvalId: input.instanceId, updatedAt: nextExportUpdatedAt(now) })
      .where(
        and(
          eq(exportJobs.id, input.businessId),
          eq(exportJobs.ownerId, input.applicantId),
          eq(exportJobs.jobType, 'users'),
          eq(exportJobs.protocolVersion, 1),
          eq(exportJobs.stage, 'approval'),
          eq(exportJobs.status, 'pending'),
          eq(exportJobs.snapshotDigest, input.businessVersion),
          input.resubmissionOf
            ? eq(exportJobs.approvalId, input.resubmissionOf)
            : isNull(exportJobs.approvalId),
          gt(exportJobs.snapshotExpiresAt, now),
        ),
      )
      .returning(),
  )
  yield* requireJobTransition(rows, '导出任务', 'approval', findExportJobByIdRepo(input.businessId))
})

export const approveExportRepo = Effect.fnUntraced(function* (
  id: string,
  approvalId: string,
  deadlineAt: Temporal.Instant,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({ deadlineAt, stage: 'publish', updatedAt: nextExportUpdatedAt(now) })
      .where(
        and(
          eq(exportJobs.id, id),
          eq(exportJobs.approvalId, approvalId),
          eq(exportJobs.stage, 'approval'),
          eq(exportJobs.status, 'pending'),
          gt(exportJobs.snapshotExpiresAt, now),
        ),
      )
      .returning(),
  )
  return yield* requireJobTransition(rows, '导出任务', 'publish', findExportJobByIdRepo(id))
})

export const stopExportRepo = Effect.fnUntraced(function* (
  job: ExportRow,
  reason: string,
  reasonCode:
    | 'CANCELLED'
    | 'APPROVAL_EXPIRED'
    | 'APPROVAL_REJECTED'
    | 'DEADLINE_EXCEEDED'
    | 'ATTEMPTS_EXHAUSTED'
    | 'POLICY_CHANGED',
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({
        status: 'failed',
        stage: reasonCode === 'CANCELLED' ? 'cancelled' : 'done',
        completedAt: now,
        errorCode: reasonCode,
        errorMessage: reason,
        updatedAt: nextExportUpdatedAt(now),
      })
      .where(
        and(
          eq(exportJobs.id, job.id),
          eq(exportJobs.protocolVersion, 1),
          inArray(exportJobs.status, ['pending', 'running']),
          job.attemptId ? eq(exportJobs.attemptId, job.attemptId) : isNull(exportJobs.attemptId),
        ),
      )
      .returning(),
  )
  const stopped = yield* requireJobTransition(
    rows,
    '导出任务',
    'failed',
    findExportJobByIdRepo(job.id),
  )
  if (job.attemptId) {
    yield* endExportAttemptRepo(job.attemptId, reasonCode)
  }
  return stopped
})

/** 由外层 `service.ts` 统一持有事务边界，确保资源登记与任务状态回写原子生效 */
export const completeExportJobWithResourceRepo = Effect.fnUntraced(function* (input: {
  readonly jobId: string
  readonly attemptId: string
  readonly filters: Record<string, unknown>
  readonly ownerId: string
  readonly departmentId: string | null
  readonly objectKey: string
  readonly filename: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly checksumSha256: string
  readonly etag: string | null
  readonly versionId: string | null
  readonly rowCount: number
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const resourceRows = yield* db.use((d) =>
    d
      .insert(resources)
      .values({
        objectKey: input.objectKey,
        originalName: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        visibility: 'private',
        status: 'uploaded',
        purpose: 'export_artifact',
        etag: input.etag,
        versionId: input.versionId,
        checksumSha256: input.checksumSha256,
        ownerId: input.ownerId,
        departmentId: input.departmentId,
        createdBy: input.ownerId,
        updatedBy: input.ownerId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: resources.id }),
  )
  const resource = yield* requireReturningRow(resourceRows, '导出文件资源')
  const publishedAt = yield* currentInstant

  const jobRows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({
        status: 'succeeded',
        stage: 'done',
        resourceId: resource.id,
        filters: input.filters,
        rowCount: input.rowCount,
        errorCode: null,
        errorMessage: null,
        completedAt: publishedAt,
        updatedAt: nextExportUpdatedAt(publishedAt),
      })
      .where(
        and(
          eq(exportJobs.id, input.jobId),
          eq(exportJobs.attemptId, input.attemptId),
          gt(exportJobs.deadlineAt, publishedAt),
          gt(exportJobs.snapshotExpiresAt, publishedAt),
          inArray(exportJobs.status, [...exportJobSourcesFor('succeeded')]),
        ),
      )
      .returning({ id: exportJobs.id }),
  )
  yield* requireJobTransition(jobRows, '导出任务', 'succeeded', findExportJobByIdRepo(input.jobId))
  yield* endExportAttemptRepo(input.attemptId, 'succeeded')
  return resource.id
})

/**
 * 仅当前领取者可释放任务，暂时失败退回等待，最终失败记录原因。
 * 返回是否真正发生状态跃迁：已进入终态（0 行命中）返回 `false`，
 * 调用方据此避免重复补发失败站内信与 SSE，防止与事务内已发出的成功通知自相矛盾。
 */
export const finishFailedExportAttemptRepo = Effect.fnUntraced(function* (
  jobId: string,
  attemptId: string,
  result: ({ status: 'pending' } | { status: 'failed'; errorMessage: string }) & {
    errorCode?: string
  },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const rows = yield* db.use((d) =>
        d
          .update(exportJobs)
          .set({
            status: result.status,
            ...(result.status === 'failed' ? { stage: 'done' as const } : {}),
            errorCode: result.errorCode ?? null,
            errorMessage: result.status === 'failed' ? result.errorMessage.slice(0, 1_000) : null,
            completedAt: result.status === 'failed' ? now : null,
            updatedAt: nextExportUpdatedAt(now),
          })
          .where(
            and(
              eq(exportJobs.id, jobId),
              eq(exportJobs.attemptId, attemptId),
              inArray(exportJobs.status, [...exportJobSourcesFor(result.status)]),
            ),
          )
          .returning({ id: exportJobs.id }),
      )
      if (rows.length) {
        yield* endExportAttemptRepo(attemptId, result.errorCode ?? result.status)
      }
      return rows.length > 0
    }),
  )
})

export const recoveryCandidatesRepo = Effect.fnUntraced(function* (
  before: Temporal.Instant,
  now: Temporal.Instant,
  limit: number,
  taskNames: readonly string[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(exportJobs)
      .where(
        and(
          eq(exportJobs.protocolVersion, 1),
          inArray(exportJobs.status, ['pending', 'running']),
          or(
            lt(exportJobs.deadlineAt, now),
            and(
              inArray(exportJobs.stage, ['prepare', 'publish']),
              lt(exportJobs.updatedAt, before),
              noPendingWorkflowIntent(exportJobs.id, taskNames),
            ),
          ),
        ),
      )
      .orderBy(
        sql`greatest(${exportJobs.updatedAt},(select ${exportAttempts.updatedAt} from ${exportAttempts} where ${exportAttempts.id}=${exportJobs.attemptId}))`,
        exportJobs.deadlineAt,
        exportJobs.id,
      )
      .limit(limit)
      .for('update', { skipLocked: true }),
  )
})

export const touchPendingExportRepo = Effect.fnUntraced(function* (
  job: ExportRow,
  now: Temporal.Instant,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({ updatedAt: nextExportUpdatedAt(now) })
      .where(
        and(
          eq(exportJobs.id, job.id),
          eq(exportJobs.status, 'pending'),
          eq(exportJobs.protocolVersion, 1),
        ),
      )
      .returning({ id: exportJobs.id }),
  )
  yield* requireJobTransition(rows, '导出任务', 'pending', findExportJobByIdRepo(job.id))
})

export const noteExportInspectionRepo = Effect.fnUntraced(function* (
  job: ExportRow,
  now: Temporal.Instant,
) {
  const db = yield* DbService
  const id = job.attemptId
  if (!id) {
    return
  }
  yield* db.use((d) =>
    d
      .update(exportAttempts)
      .set({ updatedAt: now })
      .where(
        and(
          eq(exportAttempts.id, id),
          eq(exportAttempts.jobId, job.id),
          isNull(exportAttempts.endedAt),
        ),
      ),
  )
})

export const cleanupExportSnapshotsRepo = Effect.fnUntraced(function* (now: Temporal.Instant) {
  const db = yield* DbService
  const deleted = yield* db.executeRows<{ removed: boolean }>(sql`
    with due as (
      select id from ${exportJobs} where protocol_version=1 and status in ('failed','succeeded')
        and snapshot_expires_at<=${now.toString()}::timestamptz
      order by snapshot_expires_at,id limit 100 for update skip locked
    ), victims as (
      select r.ctid from due j cross join lateral (
        select ctid from ${exportRecords} where job_id=j.id order by ordinal limit 5000
      ) r limit 5000
    ), removed as (
      delete from ${exportRecords} where ctid in (select ctid from victims) returning 1
    ), cleared as (
      -- 同语句仍能看到删除前的记录，下一轮确认快照为空后才移出到期队列。
      update ${exportJobs} j set snapshot_expires_at=null from due
      where j.id=due.id and not exists(select 1 from ${exportRecords} where job_id=j.id)
      returning 1
    ) select exists(select 1 from removed) or exists(select 1 from cleared) as removed
  `)
  const reclaimed = yield* db.executeRows(sql`with abandoned as (
    select a.id,a.object_key from ${exportAttempts} a join ${exportJobs} j on j.id=a.job_id
    where a.outcome is distinct from 'succeeded' and a.outcome is distinct from 'reclaimed'
    and (j.attempt_id is distinct from a.id or j.status='failed')
    and j.deadline_at < ${now.toString()}::timestamptz - interval '1 hour' limit 100 for update of a skip locked
  ), queued as (
    insert into ${storageDeleteQueue}(object_key,reason) select object_key,'job_retention' from abandoned on conflict(object_key) do nothing
  ) update ${exportAttempts} set outcome='reclaimed' where id in(select id from abandoned) returning 1`)
  return deleted[0]!.removed || reclaimed.length > 0
})

export const findExportResourcesRepo = Effect.fnUntraced(function* (resourceIds: string[]) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: resources.id,
        objectKey: resources.objectKey,
        ownerId: resources.ownerId,
        versionId: resources.versionId,
        etag: resources.etag,
        sizeBytes: resources.sizeBytes,
        originalName: resources.originalName,
      })
      .from(resources)
      .where(
        and(
          inArray(resources.id, resourceIds),
          eq(resources.purpose, 'export_artifact'),
          eq(resources.status, 'uploaded'),
          isNull(resources.deletedAt),
        ),
      ),
  )
})

/** 按完成时间分批删除终态任务，同步封存该任务的产物并加入对象回收队列。 */
export const deleteExpiredExportJobsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  now: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    with candidates as (
      select id from ${exportJobs}
      where protocol_version=1 and completed_at < ${cutoff.toString()}::timestamptz and status in ('succeeded', 'failed')
      order by completed_at, id
      limit ${limit}
      for update skip locked
    ), removed as (
      delete from ${exportJobs} j using candidates c
      where j.id = c.id
      returning j.id, j.resource_id
    ), retired as (
      update ${resources} r
      set deleted_at = ${now.toString()}::timestamptz, updated_at = ${now.toString()}::timestamptz
      where r.id in (select resource_id from removed)
        and r.purpose = 'export_artifact' and r.deleted_at is null
      returning r.id, r.object_key
    ), queued as (
      insert into ${storageDeleteQueue} (object_key, resource_id, reason)
      select object_key, id, 'job_retention' from retired
      union all
      select a.object_key,null::uuid,'job_retention' from ${exportAttempts} a join removed on removed.id=a.job_id
      where a.outcome is distinct from 'succeeded' and a.outcome is distinct from 'reclaimed'
        and not exists(select 1 from ${resources} r where r.object_key=a.object_key)
      on conflict (object_key) do nothing
    )
    select id from removed
  `)
  return deleted.length
})

type AsyncTasksMetric = NonNullable<
  NonNullable<NonNullable<ModuleManifest['contributes']>['dashboardMetrics']>['asyncTasks']
>

/** 上期汇总到 -1，本期按创建时间分桶。 */
export const getExportTaskBucketsRepo: AsyncTasksMetric = Effect.fnUntraced(function* (window) {
  const db = yield* DbService
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs).toString()
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const bucketIndex = sql<number>`(case
    when ${exportJobs.createdAt} < ${currentStart}::timestamptz then -1
    else least(${window.bucketCount - 1},
      floor(extract(epoch from (${exportJobs.createdAt} - ${currentStart}::timestamptz)) * 1000 / ${window.bucketMs}::numeric))
  end)::int`.as('bucket_index')

  const rows = yield* db.use((d) =>
    d
      .select({
        bucketIndex,
        successCount: sql<number>`(count(*) filter (where ${exportJobs.status} = 'succeeded'))::int`,
        failureCount: sql<number>`(count(*) filter (where ${exportJobs.status} = 'failed'))::int`,
      })
      .from(exportJobs)
      .where(
        and(
          eq(exportJobs.protocolVersion, 1),
          gte(exportJobs.createdAt, previousStart),
          lt(exportJobs.createdAt, end),
        ),
      )
      .groupBy(bucketIndex),
  )
  return rows.map((row) => ({ source: 'export' as const, ...row }))
})

// AI 提案最多确认 100 条。额外一行只用于判定提案已变化，不作为普通文件配额。
export const proposalRowsRepo = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { kind: 'dicts' }>['filter'],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: dictTypes.id,
        code: dictTypes.code,
        name: dictTypes.name,
        status: dictTypes.status,
        sortOrder: dictTypes.sortOrder,
        createdAt: dictTypes.createdAt,
      })
      .from(dictTypes)
      .where(
        and(
          isNull(dictTypes.deletedAt),
          filter.status ? eq(dictTypes.status, filter.status) : undefined,
          keywordFilter(filter.keyword, [dictTypes.code, dictTypes.name]),
        ),
      )
      .orderBy(asc(dictTypes.sortOrder), asc(dictTypes.id))
      .limit(101),
  )
})
