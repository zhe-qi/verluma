import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService, pgUniqueConstraint } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError, type TaggedAppErrorShape } from '#shared/errors'
import { type ModuleManifest } from '#shared/module-manifest'
import { noPendingWorkflowIntent } from '#shared/outbox-sql'
import { outcome } from '#shared/outcome'
import { setUserDepartment, loadRoleDepartmentIds } from '#shared/scope-strategy'
import { requireReturningRow, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import {
  type ImportJobStatus,
  type ImportJobType,
  type ListImportJobsInput,
  type RecordStatus,
} from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  accounts,
  importJobs,
  resources,
  roles,
  storageDeleteQueue,
  userRoles,
  users,
} from '@verluma/db/schema'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import { type prepareUserProvisioning } from '../users/provisioning.ts'
import { IMPORT_SOURCE_TICKET_TTL_MINUTES, importJobSourcesFor } from './logic.ts'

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
    access.isSuperAdmin ? undefined : eq(importJobs.ownerId, access.actorId),
    input.jobType ? eq(importJobs.jobType, input.jobType) : undefined,
    input.status ? eq(importJobs.status, input.status) : undefined,
  )
  const orderCol = IMPORT_JOB_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: {
          id: importJobs.id,
          createdAt: importJobs.createdAt,
          updatedAt: importJobs.updatedAt,
          ownerId: importJobs.ownerId,
          departmentId: importJobs.departmentId,
          jobType: importJobs.jobType,
          status: importJobs.status,
          originalFilename: importJobs.originalFilename,
          sourceObjectKey: importJobs.sourceObjectKey,
          totalRows: importJobs.totalRows,
          successRows: importJobs.successRows,
          failedRows: importJobs.failedRows,
          errorResourceId: importJobs.errorResourceId,
          errorMessage: importJobs.errorMessage,
          completedAt: importJobs.completedAt,
        },
        validatedRows: sql<number | null>`jsonb_array_length(${importJobs.validation}->'accepted')`,
        totalCount: windowTotalCountSql(),
      })
      .from(importJobs)
      .where(whereClause)
      .orderBy(orderExpr, asc(importJobs.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    entries.map(({ row, validatedRows, totalCount }) => ({
      row: { ...row, validatedRows: validatedRows ?? undefined },
      totalCount,
    })),
    input.page,
    () => db.use((d) => d.$count(importJobs, whereClause)),
  )
})

export const findImportJobByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d.select().from(importJobs).where(eq(importJobs.id, id)).limit(1),
  )
  return rows[0] ?? null
})

export const findImportJobByReportIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [job] = yield* db.use((d) =>
    d.select().from(importJobs).where(eq(importJobs.errorResourceId, id)).limit(1),
  )
  return job ?? null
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
      where purpose = 'import_source' and status = 'pending' and deleted_at is null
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
        extra: resources.extra,
      })
      .from(resources)
      .where(
        and(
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

export const saveImportSourceValidationRepo = Effect.fnUntraced(function* (
  input: ImportSourceTicketClaim,
  validation: Record<string, unknown>,
) {
  const db = yield* DbService
  const [saved] = yield* db.use((d) =>
    d
      .update(resources)
      .set({ extra: validation })
      .where(
        and(
          eq(resources.objectKey, input.objectKey),
          eq(resources.ownerId, input.ownerId),
          eq(resources.purpose, 'import_source'),
          eq(resources.status, 'pending'),
          isNull(resources.deletedAt),
          gte(resources.createdAt, input.notBefore),
        ),
      )
      .returning({ id: resources.id }),
  )
  return saved !== undefined
})

export const claimImportSourceTicketAtomicRepo = Effect.fnUntraced(function* (
  input: ImportSourceTicketClaim & {
    readonly etag: string | null
    readonly versionId: string | null
    readonly validationId: string
  },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [claimed] = yield* db.use((d) =>
    d
      .update(resources)
      .set({
        status: 'uploaded',
        extra: null,
        etag: input.etag,
        versionId: input.versionId,
        updatedBy: input.ownerId,
        updatedAt: now,
      })
      .where(
        and(
          eq(resources.objectKey, input.objectKey),
          eq(resources.ownerId, input.ownerId),
          eq(resources.purpose, 'import_source'),
          eq(resources.status, 'pending'),
          isNull(resources.deletedAt),
          gte(resources.createdAt, input.notBefore),
          sql`${resources.extra}->>'id' = ${input.validationId}`,
        ),
      )
      .returning({ id: resources.id }),
  )
  if (claimed) {
    return outcome('claimed')
  }
  const result = yield* inspectImportSourceTicketRepo(input)
  // 即使查询时已出现新凭证，也只有条件更新成功才算本次认领成功。
  return result.status === 'available' ? outcome('validation_changed') : result
})

export const createImportJobRepo = Effect.fnUntraced(function* (input: {
  readonly ownerId: string
  readonly departmentId: string | null
  readonly jobType: ImportJobType
  readonly originalFilename: string
  readonly sourceObjectKey: string
  readonly sourceResourceId: string
  readonly sourceEtag: string | null
  readonly sourceVersionId: string | null
  readonly validation: NonNullable<typeof importJobs.$inferInsert.validation>
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .insert(importJobs)
      .values({
        ownerId: input.ownerId,
        departmentId: input.departmentId,
        jobType: input.jobType,
        status: 'pending',
        originalFilename: input.originalFilename,
        sourceObjectKey: input.sourceObjectKey,
        sourceResourceId: input.sourceResourceId,
        sourceEtag: input.sourceEtag,
        sourceVersionId: input.sourceVersionId,
        validation: input.validation,
        totalRows: input.validation.accepted.length + input.validation.rejected.length,
        createdBy: input.ownerId,
        updatedBy: input.ownerId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '导入任务')
})

/**
 * 条件原子抢占导入任务（仅 `pending -> running`）。
 * 已进入 `running` / `failed` 的任务不可再次抢占，杜绝重复派发从首行整批重跑已提交数据。
 */
export const claimImportJobAtomicRepo = Effect.fnUntraced(function* (jobId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(importJobs)
      .set({ status: 'running', updatedAt: now })
      .where(
        and(
          eq(importJobs.id, jobId),
          inArray(importJobs.status, [...importJobSourcesFor('running')]),
        ),
      )
      .returning(),
  )
  return rows[0] ?? null
})

/** 由外层 `service.ts` 统一持有事务边界，确保错误报告资源登记与任务状态回写原子生效 */
export const completeImportJobRepo = Effect.fnUntraced(function* (input: {
  readonly jobId: string
  readonly ownerId: string
  readonly departmentId: string | null
  readonly status: Extract<ImportJobStatus, 'succeeded' | 'partial_failed' | 'failed'>
  readonly totalRows: number
  readonly successRows: number
  readonly failedRows: number
  readonly errorMessage?: string
  readonly errorReport?: {
    readonly objectKey: string
    readonly filename: string
    readonly mimeType: string
    readonly sizeBytes: number
    readonly checksumSha256: string
    readonly etag: string | null
    readonly versionId: string | null
  }
}) {
  const db = yield* DbService
  const now = yield* currentInstant

  let errorResourceId: string | null = null
  if (input.errorReport) {
    const errorReport = input.errorReport
    const resourceRows = yield* db.use((d) =>
      d
        .insert(resources)
        .values({
          objectKey: errorReport.objectKey,
          originalName: errorReport.filename,
          mimeType: errorReport.mimeType,
          sizeBytes: errorReport.sizeBytes,
          visibility: 'private',
          status: 'uploaded',
          purpose: 'import_error_report',
          etag: errorReport.etag,
          versionId: errorReport.versionId,
          checksumSha256: errorReport.checksumSha256,
          ownerId: input.ownerId,
          departmentId: input.departmentId,
          createdBy: input.ownerId,
          updatedBy: input.ownerId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: resources.id }),
    )
    const resource = yield* requireReturningRow(resourceRows, '导入错误报告资源')
    errorResourceId = resource.id
  }

  const jobRows = yield* db.use((d) =>
    d
      .update(importJobs)
      .set({
        status: input.status,
        totalRows: input.totalRows,
        successRows: input.successRows,
        failedRows: input.failedRows,
        errorResourceId,
        errorMessage: input.errorMessage ?? null,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(importJobs.id, input.jobId),
          inArray(importJobs.status, [...importJobSourcesFor(input.status)]),
        ),
      )
      .returning(),
  )
  const job = yield* requireReturningRow(jobRows, '导入任务状态回写')
  const [queuedSourceKey] = yield* queueImportJobSources([job])
  return { job, errorResourceId, queuedSourceKey }
})

/**
 * 条件原子回写导入任务失败态（仅 `running -> failed`）。
 * 已进入终态（0 行命中）返回 `null`，
 * 调用方据此避免重复补发失败站内信与 SSE，防止与事务内已发出的成功通知自相矛盾。
 */
export const failImportJobRepo = Effect.fnUntraced(function* (jobId: string, errorMessage: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const rows = yield* db.use((d) =>
        d
          .update(importJobs)
          .set({
            status: 'failed',
            errorMessage: errorMessage.slice(0, 1_000),
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(importJobs.id, jobId),
              inArray(importJobs.status, [...importJobSourcesFor('failed')]),
            ),
          )
          .returning({
            sourceResourceId: importJobs.sourceResourceId,
          }),
      )
      if (rows.length === 0) {
        return null
      }
      const [queuedSourceKey] = yield* queueImportJobSources(rows)
      return { queuedSourceKey }
    }),
  )
})

export const findImportResourceRepo = Effect.fnUntraced(function* (resourceId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(resources)
      .where(and(eq(resources.id, resourceId), isNull(resources.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

/** 查找超时未被 Worker 认领的僵尸 `pending` 导入任务（用于定时兜底重派发） */
export const findStalePendingImportJobsRepo = Effect.fnUntraced(function* (
  staleBefore: Temporal.Instant,
  limit: number,
  taskNames: readonly string[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: importJobs.id })
      .from(importJobs)
      .where(
        and(
          eq(importJobs.status, 'pending'),
          lt(importJobs.updatedAt, staleBefore),
          noPendingWorkflowIntent(importJobs.id, taskNames),
        ),
      )
      .orderBy(asc(importJobs.updatedAt))
      .limit(limit),
  )
})

/** 将长时间卡死在 `running` 的导入任务原子标记为 `failed`，允许后续重试或人工排查 */
export const failStuckRunningImportJobsRepo = Effect.fnUntraced(function* (
  stuckBefore: Temporal.Instant,
  errorMessage: string,
  limit: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const rows = yield* db.use((d) => {
        const candidates = d
          .select({ id: importJobs.id })
          .from(importJobs)
          .where(and(eq(importJobs.status, 'running'), lt(importJobs.updatedAt, stuckBefore)))
          .orderBy(asc(importJobs.updatedAt), asc(importJobs.id))
          .limit(limit)
          .for('update', { skipLocked: true })
        return d
          .update(importJobs)
          .set({
            status: 'failed',
            errorMessage: errorMessage.slice(0, 1_000),
            completedAt: now,
            updatedAt: now,
          })
          .where(inArray(importJobs.id, candidates))
          .returning({
            sourceResourceId: importJobs.sourceResourceId,
          })
      })
      const queuedSourceKeys = yield* queueImportJobSources(rows)
      return { count: rows.length, queuedSourceKeys }
    }),
  )
})

export const lockImportOwnerStateRepo = Effect.fnUntraced(function* (ownerId: string) {
  const db = yield* DbService
  const [owner] = yield* db.use((d) =>
    d
      .select({ status: users.status, mustChangePassword: users.mustChangePassword })
      .from(users)
      .where(and(eq(users.id, ownerId), isNull(users.deletedAt)))
      .for('share'),
  )
  return owner ?? null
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

/** 与该行用户写入同一事务，巡检已收回任务时整行回滚。 */
export const incrementImportSuccessRepo = Effect.fnUntraced(function* (jobId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [updated] = yield* db.use((d) =>
    d
      .update(importJobs)
      .set({ successRows: sql`COALESCE(${importJobs.successRows}, 0) + 1`, updatedAt: now })
      .where(and(eq(importJobs.id, jobId), eq(importJobs.status, 'running')))
      .returning({ id: importJobs.id }),
  )
  if (updated) {
    return
  }
  const current = yield* findImportJobByIdRepo(jobId)
  if (!current) {
    return yield* appError('NOT_FOUND', { resource: '导入任务' })
  }
  return yield* appError('STATE_TRANSITION_CONFLICT', {
    resource: '导入任务',
    from: current.status,
    to: 'running',
  })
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
 * 由外层 `service.ts` 为每一行单独开事务，使重复邮箱/用户名仅让该行失败而非整批回滚。
 */
export const insertImportedUserRepo = Effect.fnUntraced(function* (input: {
  readonly provisioning: Effect.Success<ReturnType<typeof prepareUserProvisioning>>
  readonly name: string
  readonly departmentId: string | null
  readonly roleIds: readonly string[]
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

  if (input.roleIds.length > 0) {
    yield* db.use((d) =>
      d
        .insert(userRoles)
        .values(input.roleIds.map((roleId) => ({ userId: user.id, roleId, createdAt: now })))
        .onConflictDoNothing(),
    )
  }

  return user.id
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
      where completed_at < ${cutoff.toString()}::timestamptz and status in ('succeeded', 'partial_failed', 'failed')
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
      .where(and(gte(importJobs.createdAt, previousStart), lt(importJobs.createdAt, end)))
      .groupBy(bucketIndex),
  )
  return rows.map((row) => ({ source: 'import' as const, ...row }))
})
