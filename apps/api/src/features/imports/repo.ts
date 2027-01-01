import { randomUUID } from 'node:crypto'

import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService, pgUniqueConstraint } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { setUserDepartment, loadRoleDepartmentIds } from '#shared/data-scope/strategy'
import { appError, type TaggedAppErrorShape } from '#shared/errors'
import { requireJobTransition } from '#shared/job-attempt'
import { type ModuleManifest } from '#shared/module-manifest'
import { noPendingWorkflowIntent } from '#shared/outbox-sql'
import { outcome } from '#shared/outcome'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import {
  offsetPageOrder,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  type ImportStage,
  type UserImportIssue,
  type ListImportIssuesInput,
  type ListImportJobsInput,
  type RecordStatus,
} from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  accounts,
  importJobs,
  importRecords,
  importAttempts,
  resources,
  roles,
  storageDeleteQueue,
  userRoles,
  users,
} from '@verluma/db/schema'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import type { prepareUserProvisioning } from '../users/provisioning.ts'
import {
  IMPORT_SOURCE_TICKET_TTL_MINUTES,
  IMPORT_PROTOCOL_VERSION,
  IMPORT_ATTEMPT_LIMIT,
  importJobSourcesFor,
  importPolicy,
} from './logic.ts'

export type ImportJobRow = typeof importJobs.$inferSelect
export type ImportRecord = typeof importRecords.$inferSelect
export type ImportStageTask = Extract<ImportStage, 'preflight' | 'commit' | 'report'>
const currentProtocol = eq(importJobs.protocolVersion, IMPORT_PROTOCOL_VERSION)
const ticketProtocol = sql`${resources.extra} = ${JSON.stringify({ protocolVersion: IMPORT_PROTOCOL_VERSION })}::jsonb`
const IMPORT_JOB_SORT_COLUMNS = {
  status: importJobs.status,
  updatedAt: importJobs.updatedAt,
  createdAt: importJobs.createdAt,
} as const

export const listImportJobsRepo = Effect.fnUntraced(function* (
  input: ListImportJobsInput,
  access: { readonly actorId: string; readonly isSuperAdmin: boolean },
) {
  const db = yield* DbService
  // 导入任务严格按发起人隔离（仅发起人本人或超级管理员可见），杜绝同部门低权账号查看他人导入产物
  const whereClause = and(
    currentProtocol,
    access.isSuperAdmin ? undefined : eq(importJobs.ownerId, access.actorId),
    input.jobType ? eq(importJobs.jobType, input.jobType) : undefined,
    input.status ? eq(importJobs.status, input.status) : undefined,
  )
  const orderCol = IMPORT_JOB_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const { orderBy, offset } = offsetPageOrder(input, orderCol, importJobs.id)

  // 窗口与排序只携带主键和排序字段，当页确定后再读取任务快照和配置。
  const entries = yield* db.use((d) => {
    const page = d
      .select({ id: importJobs.id, totalCount: windowTotalCountSql().as('page_total') })
      .from(importJobs)
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(input.pageSize)
      .offset(offset)
      .as('page')
    return d
      .select({ row: importJobs, totalCount: page.totalCount })
      .from(page)
      .innerJoin(importJobs, eq(importJobs.id, page.id))
      .orderBy(...orderBy)
  })

  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(importJobs, whereClause)),
  )
})

export const findImportJobByIdRepo = Effect.fnUntraced(function* (id: string, lock = false) {
  const db = yield* DbService
  const rows = yield* db.use((d) => {
    const query = d
      .select()
      .from(importJobs)
      .where(and(currentProtocol, eq(importJobs.id, id)))
      .limit(1)
    return lock ? query.for('update') : query
  })
  return rows[0] ?? null
})

/** 同一快照核对任务与文件的归属，保留尚未生成报告的任务供服务层区分状态。 */
export const findImportReportRepo = Effect.fnUntraced(function* (
  lookup: { jobId: string } | { resourceId: string },
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        job: {
          id: importJobs.id,
          ownerId: importJobs.ownerId,
          status: importJobs.status,
          errorResourceId: importJobs.errorResourceId,
          reportStatus: importJobs.reportStatus,
        },
        resource: {
          id: resources.id,
          objectKey: resources.objectKey,
          originalName: resources.originalName,
          sizeBytes: resources.sizeBytes,
          etag: resources.etag,
          versionId: resources.versionId,
        },
      })
      .from(importJobs)
      .leftJoin(
        resources,
        and(
          eq(resources.id, importJobs.errorResourceId),
          eq(resources.ownerId, importJobs.ownerId),
          eq(resources.purpose, 'import_error_report'),
          eq(resources.status, 'uploaded'),
          isNull(resources.deletedAt),
        ),
      )
      .where(
        and(
          currentProtocol,
          'jobId' in lookup
            ? eq(importJobs.id, lookup.jobId)
            : eq(importJobs.errorResourceId, lookup.resourceId),
        ),
      )
      .limit(2),
  )
  return rows.length === 1 ? rows[0]! : null
})

/** 认领与回收均锁定同一资源行；只有仍待认领的过期凭证可被回收。 */
export const reapExpiredImportSourcesRepo = Effect.fnUntraced(function* (
  before: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.executeRows<{ objectKey: string }>(sql`
    with candidates as (
      select id from ${resources}
      where extra = ${JSON.stringify({ protocolVersion: IMPORT_PROTOCOL_VERSION })}::jsonb and purpose = 'import_source' and status = 'pending' and deleted_at is null
        and created_at < ${before.toString()}::timestamptz
      order by created_at, id
      limit ${limit}
      for update skip locked
    ), reaped as (
      update ${resources} r
      set deleted_at = ${now.toString()}::timestamptz, updated_at = ${now.toString()}::timestamptz
      from candidates c
      where r.id = c.id
      returning r.id, r.object_key
    )
    insert into ${storageDeleteQueue} (object_key, resource_id, reason, next_retry_at)
    select object_key, id, 'expired_import_source', ${now.toString()}::timestamptz from reaped
    on conflict (object_key) do nothing
    returning object_key as "objectKey"
  `)
})

const queueImportJobSources = Effect.fnUntraced(function* (
  jobs: readonly { readonly sourceResourceId: string | null }[],
) {
  const resourceIds = jobs.flatMap(({ sourceResourceId }) =>
    sourceResourceId === null ? [] : [sourceResourceId],
  )
  if (resourceIds.length === 0) {
    return []
  }

  const db = yield* DbService
  const now = yield* currentInstant
  const retired = yield* db.use((d) =>
    d
      .update(resources)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          inArray(resources.id, resourceIds),
          eq(resources.purpose, 'import_source'),
          isNull(resources.deletedAt),
        ),
      )
      .returning({
        resourceId: resources.id,
        objectKey: resources.objectKey,
        createdAt: resources.createdAt,
      }),
  )
  if (retired.length === 0) {
    return []
  }

  yield* db.use((d) =>
    d
      .insert(storageDeleteQueue)
      .values(
        retired.map(({ resourceId, objectKey, createdAt }) => {
          const uploadExpiresAt = createdAt.add({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES })
          return {
            objectKey,
            resourceId,
            reason: 'import_terminal',
            nextRetryAt: Temporal.Instant.compare(uploadExpiresAt, now) > 0 ? uploadExpiresAt : now,
          }
        }),
      )
      .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
  )
  return retired.map(({ objectKey }) => objectKey)
})

export const createImportSourceTicketRepo = Effect.fnUntraced(function* (input: {
  readonly objectKey: string
  readonly originalName: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly ownerId: string
  readonly departmentId: string | null
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) =>
    d.insert(resources).values({
      ...input,
      visibility: 'private',
      status: 'pending',
      purpose: 'import_source',
      extra: { protocolVersion: IMPORT_PROTOCOL_VERSION },
      createdBy: input.ownerId,
      updatedBy: input.ownerId,
      createdAt: now,
      updatedAt: now,
    }),
  )
})

interface ImportSourceTicketClaim {
  readonly objectKey: string
  readonly ownerId: string
  readonly notBefore: Temporal.Instant
}

export const inspectImportSourceTicketRepo = Effect.fnUntraced(function* (
  input: ImportSourceTicketClaim,
) {
  const db = yield* DbService
  const [ticket] = yield* db.use((d) =>
    d
      .select({
        id: resources.id,
        status: resources.status,
        createdAt: resources.createdAt,
        originalName: resources.originalName,
        mimeType: resources.mimeType,
        sizeBytes: resources.sizeBytes,
      })
      .from(resources)
      .where(
        and(
          ticketProtocol,
          eq(resources.objectKey, input.objectKey),
          eq(resources.ownerId, input.ownerId),
          eq(resources.purpose, 'import_source'),
          isNull(resources.deletedAt),
        ),
      )
      .limit(1),
  )
  if (!ticket) {
    return outcome('not_owned_or_missing')
  }
  if (ticket.status !== 'pending') {
    return outcome('already_consumed')
  }
  if (Temporal.Instant.compare(ticket.createdAt, input.notBefore) < 0) {
    return outcome('expired')
  }
  return { status: 'available' as const, ticket }
})

export const claimImportSourceTicketAtomicRepo = Effect.fnUntraced(function* (
  input: ImportSourceTicketClaim & {
    readonly etag: string | null
    readonly versionId: string | null
    readonly resourceId: string
  },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [claimed] = yield* db.use((d) =>
    d
      .update(resources)
      .set({
        status: 'uploaded',
        etag: input.etag,
        versionId: input.versionId,
        updatedBy: input.ownerId,
        updatedAt: now,
      })
      .where(
        and(
          ticketProtocol,
          eq(resources.objectKey, input.objectKey),
          eq(resources.ownerId, input.ownerId),
          eq(resources.purpose, 'import_source'),
          eq(resources.status, 'pending'),
          isNull(resources.deletedAt),
          gte(resources.createdAt, input.notBefore),
          eq(resources.id, input.resourceId),
        ),
      )
      .returning({ id: resources.id }),
  )
  if (claimed) {
    return outcome('claimed')
  }
  const result = yield* inspectImportSourceTicketRepo(input)
  // 即使查询时已出现新凭证，也只有条件更新成功才算本次认领成功。
  return result.status === 'available' ? outcome('already_consumed') : result
})

export const lockActiveImportDepartmentRepo = (code: string) =>
  scopeStrategy?.lockDepartmentByCode(code) ?? Effect.succeed(null)

export const findActiveImportDepartmentsRepo = (codes: readonly string[]) =>
  scopeStrategy?.findActiveDepartmentsByCodes(codes) ?? Effect.succeed([])

export const findExistingImportUsersRepo = Effect.fnUntraced(function* (
  usernames: readonly string[],
  emails: readonly string[],
) {
  const db = yield* DbService
  // 数据库唯一约束也覆盖软删用户。
  return yield* db.use((d) =>
    d
      .select({ username: users.username, email: users.email })
      .from(users)
      .where(or(inArray(users.username, usernames), inArray(users.email, emails))),
  )
})

/**
 * 按角色编码批量加载启用中的角色（含数据范围、权限点及其 CUSTOM 部门集合，供 Worker 防提权校验）。
 * `customDepartmentIds` 仅统计未软删部门，确保授予 `CUSTOM` 角色时不会越出操作者可见范围。
 */
export const loadActiveImportRolesRepo = Effect.fnUntraced(function* (
  codes: readonly string[],
  lock = false,
) {
  const uniqueCodes = [...new Set(codes)]
  if (uniqueCodes.length === 0) {
    return []
  }
  const db = yield* DbService
  const roleRows = yield* db.use((d) => {
    const query = d
      .select({
        id: roles.id,
        code: roles.code,
        dataScope: roles.dataScope,
        scopeOverrides: roles.scopeOverrides,
        permissions: roles.permissions,
      })
      .from(roles)
      .where(
        and(
          sql`${roles.code} in (select jsonb_array_elements_text(${JSON.stringify(uniqueCodes)}::jsonb))`,
          eq(roles.status, 'active'),
          isNull(roles.deletedAt),
        ),
      )
      .orderBy(asc(roles.id))
    return lock ? query.for('share') : query
  })
  if (roleRows.length === 0) {
    return []
  }

  const customDepartmentsByRole = yield* loadRoleDepartmentIds(
    roleRows.filter((row) => row.dataScope === 'CUSTOM').map((row) => row.id),
  )
  return roleRows.map((row) => ({
    ...row,
    customDepartmentIds: customDepartmentsByRole.get(row.id) ?? [],
  }))
})

/** 仅用户表的这两个唯一索引能定位到列，其他约束冲突按整行报告。 */
export function importConflictField(error: TaggedAppErrorShape) {
  return match(pgUniqueConstraint(error, 'user_email_uq', 'user_username_uq'))
    .with('user_email_uq', () => 'email' as const)
    .with('user_username_uq', () => 'username' as const)
    .with(undefined, () => null)
    .exhaustive()
}

/**
 * 在单行事务内插入导入用户、凭据账号与角色绑定。
 * 由外层 `provisioning.ts` 为每一行单独开事务，使重复邮箱/用户名仅让该行失败而非整批回滚。
 */
export const insertImportedUserRepo = Effect.fnUntraced(function* (input: {
  readonly provisioning: Effect.Success<ReturnType<typeof prepareUserProvisioning>>
  readonly name: string
  readonly departmentId: string | null
  readonly grants: readonly { roleId: string; departmentId: string | null }[]
  readonly status: RecordStatus
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const userRows = yield* db.use((d) =>
    d
      .insert(users)
      .values({
        ...input.provisioning.user,
        name: input.name,
        status: input.status,
        createdAt: instantToDate(now),
        updatedAt: instantToDate(now),
      })
      .returning({ id: users.id }),
  )
  const user = yield* requireReturningRow(userRows, '导入用户')
  if (input.departmentId) {
    yield* setUserDepartment(user.id, input.departmentId)
  }

  yield* db.use((d) =>
    d.insert(accounts).values({
      accountId: user.id,
      userId: user.id,
      ...input.provisioning.credential,
      createdAt: instantToDate(now),
      updatedAt: instantToDate(now),
    }),
  )

  if (input.grants.length > 0) {
    yield* db.use((d) =>
      d
        .insert(userRoles)
        .values(input.grants.map((grant) => ({ userId: user.id, ...grant, createdAt: now })))
        .onConflictDoNothing(),
    )
  }

  return user.id
})

// 只信任该任务已结束且未发布的执行记录。成功快照、当前执行和已登记资源不可回收。
const unreferencedAttempt = sql`
  j.protocol_version=${IMPORT_PROTOCOL_VERSION}
  and a.stage in ('preflight','report') and a.object_key is not null
  and a.ended_at is not null and a.error_code is not null
  and j.attempt_id is distinct from a.id and j.validation_id is distinct from a.id
  and j.snapshot->>'objectKey' is distinct from a.object_key
  and j.source_object_key is distinct from a.object_key
  and not exists (select 1 from ${resources} r where r.object_key=a.object_key)
  and not exists (
    select 1 from ${importAttempts} other
    where other.job_id=j.id and other.id<>a.id and other.object_key=a.object_key
      and (other.ended_at is null or other.error_code is null)
  )
`

/** 旧上传完成时，接管方先前排入的删除可能已经结束。刷新领取时间使先前的清理租约失效。 */
export const queueObsoleteImportAttemptRepo = Effect.fnUntraced(function* (
  jobId: string,
  attemptId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [queued] = yield* db.executeRows<{ objectKey: string }>(sql`
    insert into ${storageDeleteQueue} as q (object_key,reason,next_retry_at)
    select a.object_key,'import_attempt',${now.toString()}::timestamptz
    from ${importAttempts} a join ${importJobs} j on j.id=a.job_id
    where j.id=${jobId} and a.id=${attemptId} and ${unreferencedAttempt}
    on conflict (object_key) do update set next_retry_at=excluded.next_retry_at
      where q.reason='import_attempt' and q.resource_id is null
    returning object_key as "objectKey"
  `)
  return queued?.objectKey ?? null
})

/** 按完成时间分批删除终态任务，同步封存该任务的产物并加入对象回收队列。 */
export const deleteExpiredImportJobsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  now: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    with candidates as (
      select id from ${importJobs}
      where protocol_version = ${IMPORT_PROTOCOL_VERSION} and stage in ('done','cancelled') and completed_at < ${cutoff.toString()}::timestamptz and status in ('succeeded', 'partial_failed', 'failed')
      order by completed_at, id
      limit ${limit}
      for update skip locked
    ), removed as (
      delete from ${importJobs} j using candidates c
      where j.id = c.id
      returning j.id, j.error_resource_id
    ), retired as (
      update ${resources} r
      set deleted_at = ${now.toString()}::timestamptz, updated_at = ${now.toString()}::timestamptz
      where r.id in (select error_resource_id from removed)
        and r.purpose = 'import_error_report' and r.deleted_at is null
      returning r.id, r.object_key
    ), queued as (
      insert into ${storageDeleteQueue} (object_key, resource_id, reason)
      select object_key, id, 'job_retention' from retired
      union all
      -- 上传结束后旧进程退出、未及补偿时，在执行记录级联清除前最后核对私有键。
      select a.object_key, null::uuid, 'import_attempt'
      from ${importAttempts} a join ${importJobs} j on j.id=a.job_id join candidates c on c.id=j.id
      where ${unreferencedAttempt}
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
export const getImportTaskBucketsRepo: AsyncTasksMetric = Effect.fnUntraced(function* (window) {
  const db = yield* DbService
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs).toString()
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const bucketIndex = sql<number>`(case
    when ${importJobs.createdAt} < ${currentStart}::timestamptz then -1
    else least(${window.bucketCount - 1},
      floor(extract(epoch from (${importJobs.createdAt} - ${currentStart}::timestamptz)) * 1000 / ${window.bucketMs}::numeric))
  end)::int`.as('bucket_index')

  const rows = yield* db.use((d) =>
    d
      .select({
        bucketIndex,
        successCount: sql<number>`(count(*) filter (where ${importJobs.status} = 'succeeded'))::int`,
        failureCount: sql<number>`(count(*) filter (where ${importJobs.status} in ('failed', 'partial_failed')))::int`,
      })
      .from(importJobs)
      .where(
        and(
          currentProtocol,
          gte(importJobs.createdAt, previousStart),
          lt(importJobs.createdAt, end),
        ),
      )
      .groupBy(bucketIndex),
  )
  return rows.map((row) => ({ source: 'import' as const, ...row }))
})

export const createImportJobRepo = Effect.fnUntraced(function* (
  input: typeof importJobs.$inferInsert,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) => d.insert(importJobs).values(input).returning())
  return yield* requireReturningRow(rows, '导入任务')
})

function currentAttempt(job: ImportJobRow) {
  return and(
    currentProtocol,
    eq(importJobs.id, job.id),
    eq(importJobs.stage, job.stage),
    eq(importJobs.status, job.status),
    eq(importJobs.attempts, job.attempts),
    job.attemptId ? eq(importJobs.attemptId, job.attemptId) : isNull(importJobs.attemptId),
  )
}

/** 过期、失去领取权或已取消的执行不能写入进度、结果和业务行。 */
export const lockActiveImportRepo = Effect.fnUntraced(function* (job: ImportJobRow) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(importJobs)
      .where(
        and(currentAttempt(job), eq(importJobs.status, 'running'), gt(importJobs.deadlineAt, now)),
      )
      .for('update'),
  )
  return yield* requireJobTransition(rows, '导入任务', 'running', findImportJobByIdRepo(job.id))
})

export const updateImportJobRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  change: Partial<typeof importJobs.$inferInsert>,
  allowExpired = false,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const status = change.status ?? job.status
  const rows = yield* db.use((d) =>
    d
      .update(importJobs)
      .set({ ...change, updatedAt: now })
      .where(
        and(
          currentAttempt(job),
          eq(importJobs.status, job.status),
          status === job.status
            ? undefined
            : inArray(importJobs.status, [...importJobSourcesFor(status)]),
          allowExpired ? undefined : gt(importJobs.deadlineAt, now),
        ),
      )
      .returning(),
  )
  return yield* requireJobTransition(rows, '导入任务', status, findImportJobByIdRepo(job.id))
})

export const claimImportJobAtomicRepo = Effect.fnUntraced(function* (
  jobId: string,
  stage: ImportStageTask,
  runId: string,
  objectKey: string | null,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const attemptId = randomUUID()
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const [job] = yield* db.use((d) =>
        d
          .update(importJobs)
          .set({
            status: 'running',
            attemptId,
            runId,
            updatedAt: now,
            attempts: sql`${importJobs.attempts}+1`,
            errorCode: null,
            errorMessage: null,
            ...(stage === 'report' ? { reportStatus: 'running' as const } : {}),
            ...(stage === 'preflight' ? { totalRows: 0 } : {}),
          })
          .where(
            and(
              currentProtocol,
              eq(importJobs.id, jobId),
              eq(importJobs.stage, stage),
              inArray(importJobs.status, [...importJobSourcesFor('running')]),
              lt(importJobs.attempts, IMPORT_ATTEMPT_LIMIT),
              sql`${importJobs.errorCode} is distinct from 'POLICY_CHANGED'`,
              isNotNull(importJobs.queuedAt),
              gt(importJobs.deadlineAt, now),
            ),
          )
          .returning(),
      )
      if (!job) {
        const [found] = yield* db.use((d) =>
          d
            .select({ version: importJobs.protocolVersion })
            .from(importJobs)
            .where(eq(importJobs.id, jobId))
            .limit(1),
        )
        if (found && found.version !== IMPORT_PROTOCOL_VERSION) {
          yield* Effect.logWarning('导入任务协议版本无效，已拒绝执行', {
            jobId,
            code: 'PROTOCOL_MISMATCH',
          })
        }
        return null
      }
      yield* db.use((d) =>
        d.insert(importAttempts).values({
          id: attemptId,
          jobId,
          stage,
          runId,
          objectKey,
          queuedAt: job.queuedAt!,
          createdAt: now,
          updatedAt: now,
        }),
      )
      return { ...job, attemptId, runId, objectKey, stage }
    }),
  )
})

export const endImportAttemptRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  errorCode: string | null = null,
  delayUntil?: Temporal.Instant,
) {
  if (!job.attemptId) {
    return
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const [attempt] = yield* db.use((d) =>
    d
      .update(importAttempts)
      .set({ endedAt: now, updatedAt: now, errorCode })
      .where(
        and(
          eq(importAttempts.jobId, job.id),
          eq(importAttempts.id, job.attemptId!),
          isNull(importAttempts.endedAt),
        ),
      )
      .returning(),
  )
  if (!attempt) {
    return yield* appError('CONFLICT', { resource: '导入执行记录' })
  }
  if (errorCode && attempt.objectKey) {
    yield* db.use((d) =>
      d
        .insert(storageDeleteQueue)
        .values({
          objectKey: attempt.objectKey!,
          reason: 'import_attempt',
          nextRetryAt: delayUntil ?? now,
        })
        .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
    )
  }
})

/** 仅从任务内的资源引用和已发布的预检执行记录取键，不依赖可变的用户输入。 */
export const retireImportSourcesRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  delayUntil?: Temporal.Instant,
) {
  const keys = yield* queueImportJobSources([job])
  if (!job.validationId) {
    return keys
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const [attempt] = yield* db.use((d) =>
    d
      .select({ objectKey: importAttempts.objectKey })
      .from(importAttempts)
      .where(
        and(
          eq(importAttempts.id, job.validationId!),
          eq(importAttempts.jobId, job.id),
          eq(importAttempts.stage, 'preflight'),
          isNull(importAttempts.errorCode),
        ),
      ),
  )
  if (attempt?.objectKey) {
    keys.push(attempt.objectKey)
    yield* db.use((d) =>
      d
        .insert(storageDeleteQueue)
        .values({
          objectKey: attempt.objectKey!,
          reason: 'import_snapshot',
          nextRetryAt: delayUntil ?? now,
        })
        .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
    )
  }
  return keys
})

export const registerReportRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  report: NonNullable<ImportJobRow['snapshot']>,
) {
  const format = importPolicy(job.policy)?.reportFormat
  if (!format) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入报告格式无效' })
  }
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .insert(resources)
      .values({
        ...report,
        originalName: '导入失败报告-' + job.id + '.' + format,
        mimeType: spreadsheetFormats[format].mimeType,
        purpose: 'import_error_report',
        visibility: 'private',
        status: 'uploaded',
        ownerId: job.ownerId,
        departmentId: job.departmentId,
        createdBy: job.ownerId,
        updatedBy: job.ownerId,
      })
      .returning({ id: resources.id }),
  )
  return (yield* requireReturningRow(rows, '导入错误报告资源')).id
})

export const findReconcileCandidatesRepo = Effect.fnUntraced(function* (
  now: Temporal.Instant,
  limit: number,
  names: readonly string[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(importJobs)
      .where(
        and(
          currentProtocol,
          inArray(importJobs.status, ['pending', 'running']),
          isNotNull(importJobs.deadlineAt),
          or(
            lte(importJobs.deadlineAt, now),
            and(
              eq(importJobs.status, 'running'),
              lt(importJobs.updatedAt, now.subtract({ minutes: 1 })),
            ),
            and(
              eq(importJobs.status, 'pending'),
              inArray(importJobs.stage, ['preflight', 'commit', 'report']),
              sql`${importJobs.errorCode} is distinct from 'POLICY_CHANGED'`,
              lt(importJobs.updatedAt, now.subtract({ minutes: 1 })),
              noPendingWorkflowIntent(importJobs.id, names),
            ),
          ),
        ),
      )
      // 运行状态未知时轮换巡检顺序，不让一批失联任务永久占满名额。
      .orderBy(
        sql`greatest(${importJobs.updatedAt},(select ${importAttempts.updatedAt} from ${importAttempts} where ${importAttempts.id}=${importJobs.attemptId}))`,
        asc(importJobs.id),
      )
      .limit(limit)
      .for('update', { skipLocked: true }),
  )
})

export const noteImportInspectionRepo = Effect.fnUntraced(function* (
  candidate: ImportJobRow,
  now: Temporal.Instant,
) {
  if (!candidate.attemptId) {
    return
  }
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .update(importAttempts)
      .set({ updatedAt: now })
      .where(
        and(
          eq(importAttempts.id, candidate.attemptId!),
          eq(importAttempts.jobId, candidate.id),
          isNull(importAttempts.endedAt),
        ),
      ),
  )
})

export const loadPreflightDuplicatesRepo = Effect.fnUntraced(function* (
  validationId: string,
  usernames: string[],
  emails: string[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ username: importRecords.usernameKey, email: importRecords.emailKey })
      .from(importRecords)
      .where(
        and(
          eq(importRecords.validationId, validationId),
          or(
            inArray(importRecords.usernameKey, usernames),
            inArray(importRecords.emailKey, emails),
          ),
        ),
      ),
  )
})

export const appendImportRecordsRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  rows: (typeof importRecords.$inferInsert)[],
) {
  if (!rows.length) {
    return
  }
  const db = yield* DbService
  yield* db.withTransaction(
    Effect.gen(function* () {
      const current = yield* lockActiveImportRepo(job)
      if ((current.totalRows ?? 0) + 1 !== rows[0]!.ordinal) {
        return yield* appError('CONFLICT', { resource: '导入记录顺序' })
      }
      yield* db.use((d) => d.insert(importRecords).values(rows))
      yield* updateImportJobRepo(job, { totalRows: rows.at(-1)!.ordinal })
    }),
  )
})

export const pageImportRecordsRepo = Effect.fnUntraced(function* (
  jobId: string,
  validationId: string,
  after: number,
  limit: number,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(importRecords)
      .where(
        and(
          eq(importRecords.jobId, jobId),
          eq(importRecords.validationId, validationId),
          gt(importRecords.ordinal, after),
        ),
      )
      .orderBy(asc(importRecords.ordinal))
      .limit(limit),
  )
})

export const pageImportIssuesRepo = Effect.fnUntraced(function* (
  validationId: string,
  input: ListImportIssuesInput,
) {
  const db = yield* DbService
  const where = and(
    eq(importRecords.jobId, input.id),
    eq(importRecords.validationId, validationId),
    isNotNull(importRecords.code),
  )
  const rows = yield* db.use((d) =>
    d
      .select({ row: importRecords, totalCount: windowTotalCountSql() })
      .from(importRecords)
      .where(where)
      .orderBy(asc(importRecords.ordinal))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  return yield* resolveWindowPage(rows, input.page, () =>
    db.use((d) => d.$count(importRecords, where)),
  )
})

/** 与用户、账号、角色同事务完成。记录和连续检查点必须同时命中，任一冲突都回滚。 */
export const commitImportRowRepo = Effect.fnUntraced(function* (
  job: ImportJobRow,
  record: ImportRecord,
  issue: Pick<UserImportIssue, 'field' | 'code' | 'reason'> | null,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const updated = yield* db.use((d) =>
    d
      .update(importRecords)
      .set({ ...issue, committed: true, updatedAt: now })
      .where(
        and(
          eq(importRecords.id, record.id),
          eq(importRecords.jobId, job.id),
          eq(importRecords.validationId, job.validationId!),
          eq(importRecords.sheet, record.sheet),
          eq(importRecords.ordinal, record.ordinal),
          eq(importRecords.accepted, true),
          eq(importRecords.committed, false),
        ),
      )
      .returning({ id: importRecords.id }),
  )
  if (!updated.length) {
    return yield* appError('CONFLICT', { resource: '导入记录' })
  }
  const rows = yield* db.use((d) =>
    d
      .update(importJobs)
      .set({
        checkpoint: record.ordinal,
        updatedAt: now,
        ...(issue
          ? { failedRows: sql`${importJobs.failedRows}+1` }
          : { successRows: sql`${importJobs.successRows}+1` }),
      })
      .where(
        and(
          currentAttempt(job),
          eq(importJobs.status, 'running'),
          gt(importJobs.deadlineAt, now),
          eq(importJobs.checkpoint, record.ordinal - 1),
        ),
      )
      .returning({ id: importJobs.id }),
  )
  yield* requireJobTransition(rows, '导入任务', 'running', findImportJobByIdRepo(job.id))
})

/** 未发布的工作集与已完成的成功行仅短期保留，问题保留至任务清理。 */
export const pruneImportRecordsRepo = Effect.fnUntraced(function* (cutoff: Temporal.Instant) {
  const db = yield* DbService
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    with due as (
      select id,attempt_id,validation_id from ${importJobs}
      where protocol_version=${IMPORT_PROTOCOL_VERSION} and records_pruned_at is null
        and stage in ('done','cancelled') and completed_at < ${cutoff.toString()}::timestamptz
      order by completed_at,id limit 100 for update skip locked
    ), candidates as materialized (
      select j.id as job_id,r.id from due j cross join lateral (
        select x.id from ${importRecords} x where x.job_id=j.id
          and x.created_at < ${cutoff.toString()}::timestamptz
          and (x.code is null or (x.validation_id is distinct from j.attempt_id and x.validation_id is distinct from j.validation_id))
        limit 5000
      ) r limit 5000
    ), marked as (
      -- 终态不再追加明细。只有本轮完整扫描且无待删行，才结束后续巡检。
      update ${importJobs} j set records_pruned_at=now() from due
      where j.id=due.id and (select count(*) from candidates)<5000
        and not exists(select 1 from candidates c where c.job_id=j.id)
        and not exists(select 1 from ${importRecords} recent where recent.job_id=j.id and recent.created_at >= ${cutoff.toString()}::timestamptz)
    ), obsolete as (
      select x.id from ${importJobs} j cross join lateral (
        select r.id from ${importRecords} r where r.job_id=j.id
          and r.created_at < ${cutoff.toString()}::timestamptz
          and r.validation_id is distinct from j.attempt_id and r.validation_id is distinct from j.validation_id
        limit 5000
      ) x where j.protocol_version=${IMPORT_PROTOCOL_VERSION} and j.stage not in ('done','cancelled')
      limit (5000-(select count(*) from candidates))
    )
    delete from ${importRecords} r where r.id in (select id from candidates union all select id from obsolete) returning r.id
  `)
  return deleted.length
})
