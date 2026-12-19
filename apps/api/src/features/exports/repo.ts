import { and, asc, count, desc, eq, gte, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { requireJobTransition } from '#shared/job-attempt'
import { type ModuleManifest } from '#shared/module-manifest'
import { noPendingWorkflowIntent } from '#shared/outbox-sql'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import { usersListWhere } from '#shared/users-list-filters'
import {
  EXPORT_DATASET_LIMIT,
  type ExportFileFormat,
  type ExportJobStatus,
  type ExportJobType,
  type ListExportJobsInput,
} from '@verluma/contract'
import { type ExportJobSource } from '@verluma/contract/enums'
import { dateToInstant } from '@verluma/db/columns'
import {
  auditLogs,
  dictTypes,
  exportJobs,
  loginLogs,
  params,
  resources,
  storageDeleteQueue,
  users,
} from '@verluma/db/schema'

import { exportJobSourcesFor, type ParsedExportFilter } from './logic.ts'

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
    access.isSuperAdmin ? undefined : eq(exportJobs.ownerId, access.actorId),
    input.jobType ? eq(exportJobs.jobType, input.jobType) : undefined,
    input.status ? eq(exportJobs.status, input.status) : undefined,
  )
  const orderCol = EXPORT_JOB_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: exportJobs,
        totalCount: windowTotalCountSql(),
      })
      .from(exportJobs)
      .where(whereClause)
      .orderBy(orderExpr, asc(exportJobs.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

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
    d.select().from(exportJobs).where(eq(exportJobs.id, id)).limit(1),
  )
  return rows[0] ?? null
})

export const findExportJobByResourceIdRepo = Effect.fnUntraced(function* (resourceId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d.select().from(exportJobs).where(eq(exportJobs.resourceId, resourceId)).limit(2),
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
export const claimExportJobAtomicRepo = Effect.fnUntraced(function* (jobId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({ status: 'running', updatedAt: nextExportUpdatedAt(now) })
      .where(
        and(
          eq(exportJobs.id, jobId),
          inArray(exportJobs.status, [...exportJobSourcesFor('running')]),
        ),
      )
      .returning(),
  )
  return rows[0] ?? null
})

const loadDictsExportDataset = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { readonly kind: 'dicts' }>['filter'],
) {
  const db = yield* DbService
  const whereClause = and(
    isNull(dictTypes.deletedAt),
    filter.status ? eq(dictTypes.status, filter.status) : undefined,
    keywordFilter(filter.keyword, [dictTypes.code, dictTypes.name]),
  )
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(dictTypes)
      .where(whereClause)
      .orderBy(asc(dictTypes.sortOrder), asc(dictTypes.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  return {
    kind: 'dicts' as const,
    rows: rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      status: r.status,
      sortOrder: r.sortOrder,
      createdAt: r.createdAt,
    })),
  }
})

const loadParamsExportDataset = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { readonly kind: 'params' }>['filter'],
) {
  const db = yield* DbService
  const whereClause = and(
    filter.valueType ? eq(params.valueType, filter.valueType) : undefined,
    filter.isPublic === undefined ? undefined : eq(params.isPublic, filter.isPublic),
    keywordFilter(filter.keyword, [params.key, params.name]),
  )
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(params)
      .where(whereClause)
      .orderBy(asc(params.key), asc(params.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  return {
    kind: 'params' as const,
    rows: rows.map((r) => ({
      key: r.key,
      name: r.name,
      value: r.value,
      valueType: r.valueType,
      isPublic: r.isPublic,
    })),
  }
})

const loadAuditLogsExportDataset = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { readonly kind: 'audit_logs' }>['filter'],
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: auditLogs.departmentId,
    ownerIdCol: auditLogs.actorId,
  })
  const whereClause = and(
    scopeFilter,
    filter.action ? eq(auditLogs.action, filter.action) : undefined,
    filter.resourceType ? eq(auditLogs.resourceType, filter.resourceType) : undefined,
    filter.traceId ? eq(auditLogs.traceId, filter.traceId) : undefined,
    keywordFilter(filter.keyword, [
      auditLogs.actorName,
      auditLogs.action,
      auditLogs.resourceType,
      auditLogs.resourceId,
    ]),
  )
  // 仅投影导出所需标量列，避免把体积巨大的 before/afterSnapshot JSONB 读入内存后丢弃
  const rows = yield* db.use((d) =>
    d
      .select({
        actorName: auditLogs.actorName,
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        traceId: auditLogs.traceId,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(whereClause)
      .orderBy(desc(auditLogs.createdAt), asc(auditLogs.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  return { kind: 'audit_logs' as const, rows }
})

const loadLoginLogsExportDataset = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { readonly kind: 'login_logs' }>['filter'],
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: loginLogs.departmentId,
    ownerIdCol: loginLogs.userId,
  })
  const whereClause = and(
    scopeFilter,
    filter.eventType ? eq(loginLogs.eventType, filter.eventType) : undefined,
    filter.status ? eq(loginLogs.status, filter.status) : undefined,
    keywordFilter(filter.keyword, [
      loginLogs.username,
      loginLogs.userName,
      loginLogs.ipAddress,
      loginLogs.failureReason,
    ]),
  )
  const rows = yield* db.use((d) =>
    d
      .select({
        username: loginLogs.username,
        userName: loginLogs.userName,
        eventType: loginLogs.eventType,
        status: loginLogs.status,
        failureReason: loginLogs.failureReason,
        ipAddress: loginLogs.ipAddress,
        traceId: loginLogs.traceId,
        createdAt: loginLogs.createdAt,
      })
      .from(loginLogs)
      .where(whereClause)
      .orderBy(desc(loginLogs.createdAt), asc(loginLogs.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  return { kind: 'login_logs' as const, rows }
})

function fullUserVersionProjection() {
  return sql<string>`encode(sha256(convert_to(jsonb_build_array(
    ${users.id}, ${users.name}, ${users.email}, ${users.username}, ${users.status},
    extract(epoch from ${users.createdAt}), extract(epoch from ${users.updatedAt})
  )::text, 'UTF8')), 'hex')`
}

// 先按 CSV 的稳定顺序截到上限加一，再拼接逐行十六进制摘要。空集对应空串。
function userExportSnapshot(d: DrizzleDb, where: SQL | undefined) {
  const selected = d.$with('selected').as(
    d
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        username: users.username,
        status: users.status,
        createdAt: users.createdAt,
        digest: fullUserVersionProjection().as('digest'),
      })
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt), asc(users.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  const summary = d
    .select({
      rowCount: count().as('row_count'),
      businessVersion: sql<string>`'users-csv-v1:' || encode(sha256(convert_to(coalesce(
      string_agg(${selected.digest}, '' order by ${selected.createdAt} desc, ${selected.id} asc), ''
    ), 'UTF8')), 'hex')`.as('business_version'),
    })
    .from(selected)
  return { selected, summary }
}

export const getFullUserExportSnapshotRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const [snapshot] = yield* db.use((d) => {
    const { selected, summary } = userExportSnapshot(d, usersListWhere({}, { kind: 'ALL' }))
    return d.with(selected).select().from(summary.as('summary'))
  })
  return snapshot!
})

const loadUsersExportDataset = Effect.fnUntraced(function* (
  filter: Extract<ParsedExportFilter, { readonly kind: 'users' }>['filter'],
  scope: DataScopePlan,
  withVersions: boolean,
) {
  const db = yield* DbService
  const where = usersListWhere(filter, scope)
  if (withVersions) {
    // 摘要和 CSV 来自同一条语句的同一批数据。空集也保留摘要，仅首行携带它。
    const entries = yield* db.use((d) => {
      const { selected, summary } = userExportSnapshot(d, where)
      const metadata = summary.as('metadata')
      return d
        .with(selected)
        .select({
          row: {
            name: selected.name,
            email: selected.email,
            username: selected.username,
            status: selected.status,
            createdAt: selected.createdAt,
          },
          businessVersion: sql<
            string | null
          >`case when row_number() over (order by ${selected.createdAt} desc, ${selected.id} asc) = 1 then ${metadata.businessVersion} end`,
        })
        .from(metadata)
        .leftJoin(selected, sql`true`)
        .orderBy(desc(selected.createdAt), asc(selected.id))
    })
    return {
      kind: 'users' as const,
      rows: entries.flatMap(({ row }) =>
        row ? [{ ...row, createdAt: dateToInstant(row.createdAt) }] : [],
      ),
      businessVersion: entries[0]!.businessVersion,
    }
  }
  const rows = yield* db.use((d) =>
    d
      .select({
        name: users.name,
        email: users.email,
        username: users.username,
        status: users.status,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt), asc(users.id))
      .limit(EXPORT_DATASET_LIMIT + 1),
  )
  return {
    kind: 'users' as const,
    rows: rows.map((row) => ({ ...row, createdAt: dateToInstant(row.createdAt) })),
    businessVersion: null,
  }
})

export const loadExportDatasetRepo = Effect.fnUntraced(function* (
  parsedFilter: ParsedExportFilter,
  scope: DataScopePlan,
  withUserVersions = false,
) {
  return yield* match(parsedFilter)
    .with({ kind: 'dicts' }, ({ filter }) => loadDictsExportDataset(filter))
    .with({ kind: 'params' }, ({ filter }) => loadParamsExportDataset(filter))
    .with({ kind: 'audit_logs' }, ({ filter }) => loadAuditLogsExportDataset(filter, scope))
    .with({ kind: 'login_logs' }, ({ filter }) => loadLoginLogsExportDataset(filter, scope))
    .with({ kind: 'users' }, ({ filter }) =>
      loadUsersExportDataset(filter, scope, withUserVersions),
    )
    .exhaustive()
})

/** 由外层 `service.ts` 统一持有事务边界，确保资源登记与任务状态回写原子生效 */
export const completeExportJobWithResourceRepo = Effect.fnUntraced(function* (input: {
  readonly jobId: string
  readonly claimedAt: Temporal.Instant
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

  const jobRows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({
        status: 'succeeded',
        resourceId: resource.id,
        filters: input.filters,
        rowCount: input.rowCount,
        errorMessage: null,
        completedAt: now,
        updatedAt: nextExportUpdatedAt(now),
      })
      .where(
        and(
          eq(exportJobs.id, input.jobId),
          eq(exportJobs.updatedAt, input.claimedAt),
          inArray(exportJobs.status, [...exportJobSourcesFor('succeeded')]),
        ),
      )
      .returning({ id: exportJobs.id }),
  )
  yield* requireJobTransition(jobRows, '导出任务', 'succeeded', findExportJobByIdRepo(input.jobId))
  return resource.id
})

/**
 * 仅当前领取者可释放任务，暂时失败退回等待，最终失败记录原因。
 * 返回是否真正发生状态跃迁：已进入终态（0 行命中）返回 `false`，
 * 调用方据此避免重复补发失败站内信与 SSE，防止与事务内已发出的成功通知自相矛盾。
 */
export const finishFailedExportAttemptRepo = Effect.fnUntraced(function* (
  jobId: string,
  claimedAt: Temporal.Instant,
  result: { status: 'pending' } | { status: 'failed'; errorMessage: string },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(exportJobs)
      .set({
        status: result.status,
        errorMessage: result.status === 'failed' ? result.errorMessage.slice(0, 1_000) : null,
        completedAt: result.status === 'failed' ? now : null,
        updatedAt: nextExportUpdatedAt(now),
      })
      .where(
        and(
          eq(exportJobs.id, jobId),
          eq(exportJobs.updatedAt, claimedAt),
          inArray(exportJobs.status, [...exportJobSourcesFor(result.status)]),
        ),
      )
      .returning({ id: exportJobs.id }),
  )
  return rows.length > 0
})

/** 查找超时未被 Worker 认领的僵尸 `pending` 导出任务（用于定时兜底重派发） */
export const findStalePendingExportJobsRepo = Effect.fnUntraced(function* (
  staleBefore: Temporal.Instant,
  limit: number,
  taskNames: readonly string[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: exportJobs.id, source: exportJobs.source })
      .from(exportJobs)
      .where(
        and(
          eq(exportJobs.status, 'pending'),
          lt(exportJobs.updatedAt, staleBefore),
          noPendingWorkflowIntent(exportJobs.id, taskNames),
        ),
      )
      .orderBy(asc(exportJobs.updatedAt))
      .limit(limit),
  )
})

/** 将长时间卡死在 `running` 的导出任务原子标记为 `failed`，允许后续重试或人工排查 */
export const failStuckRunningExportJobsRepo = Effect.fnUntraced(function* (
  stuckBefore: Temporal.Instant,
  errorMessage: string,
  limit: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [result] = yield* db.executeRows<{ total: number }>(sql`
    with candidates as (
      select id, updated_at from ${exportJobs}
      where status = 'running' and updated_at < ${stuckBefore.toString()}::timestamptz
      order by updated_at, id limit ${limit} for update skip locked
    ), failed as (
      update ${exportJobs} set status = 'failed', error_message = ${errorMessage.slice(0, 1_000)},
        completed_at = ${now.toString()}::timestamptz, updated_at = ${nextExportUpdatedAt(now)}
      from candidates c where ${exportJobs.id} = c.id and ${exportJobs.updatedAt} = c.updated_at
        and ${exportJobs.status} = 'running' and ${exportJobs.updatedAt} < ${stuckBefore.toString()}::timestamptz
      returning 1
    )
    select count(*)::int as total from failed
  `)
  return result!.total
})

export const findExportResourcesRepo = Effect.fnUntraced(function* (resourceIds: string[]) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: resources.id,
        objectKey: resources.objectKey,
        purpose: resources.purpose,
        versionId: resources.versionId,
        originalName: resources.originalName,
      })
      .from(resources)
      .where(and(inArray(resources.id, resourceIds), isNull(resources.deletedAt))),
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
      where completed_at < ${cutoff.toString()}::timestamptz and status in ('succeeded', 'failed')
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
      .where(and(gte(exportJobs.createdAt, previousStart), lt(exportJobs.createdAt, end)))
      .groupBy(bucketIndex),
  )
  return rows.map((row) => ({ source: 'export' as const, ...row }))
})
