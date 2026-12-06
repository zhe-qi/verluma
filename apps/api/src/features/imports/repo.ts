import { and, asc, count, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { outcome } from '#shared/outcome'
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
  departments,
  importJobs,
  resources,
  roleDepartments,
  roles,
  storageDeleteQueue,
  userRoles,
  users,
} from '@verluma/db/schema'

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
        row: importJobs,
        totalCount: windowTotalCountSql(),
      })
      .from(importJobs)
      .where(whereClause)
      .orderBy(orderExpr, asc(importJobs.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(importJobs).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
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

/**
 * 封存过期未消费的凭证和历史孤儿源文件，同事务两阶段复核后入队：
 * 在 READ COMMITTED 下，先锁资源行再在新语句快照复核任务引用与状态，
 * 避免与并发认领凭证创建任务产生竞态导致误删刚被认领的对象。
 */
export const reapExpiredImportSourcesRepo = Effect.fnUntraced(function* (
  before: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const locked = yield* db.executeRows<{ id: string }>(sql`
        select r.id from ${resources} r
        where r.purpose = 'import_source' and r.deleted_at is null
          and r.created_at < ${before.toString()}::timestamptz
          and (
            r.status = 'pending'
            or not exists (
              select 1 from ${importJobs} j
              where j.source_object_key = r.object_key
                and j.status in ('pending', 'running')
            )
          )
        order by r.created_at, r.id
        limit ${limit}
        for update of r skip locked
      `)
      if (locked.length === 0) {
        return []
      }
      const lockedIds = locked.map((row) => row.id)
      // 持有行锁后的下一条语句可见最新已提交的 import_jobs 与资源 status，复核无并发认领再封存入队
      return yield* db.executeRows<{ objectKey: string }>(sql`
        with reaped as (
          update ${resources} r
          set deleted_at = ${now.toString()}::timestamptz, updated_at = ${now.toString()}::timestamptz
          where r.id in (${sql.join(
            lockedIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
            and r.deleted_at is null
            and not exists (
              select 1 from ${importJobs} j
              where j.source_object_key = r.object_key
                and j.status in ('pending', 'running')
            )
          returning r.id, r.object_key
        )
        insert into ${storageDeleteQueue} (object_key, resource_id, reason, next_retry_at)
        select object_key, id, 'expired_import_source', ${now.toString()}::timestamptz from reaped
        on conflict (object_key) do nothing
        returning object_key as "objectKey"
      `)
    }),
  )
})

interface ImportSourceResource {
  readonly sourceObjectKey: string
  readonly sourceResourceId: string | null
}

const queueImportJobSources = Effect.fnUntraced(function* (jobs: readonly ImportSourceResource[]) {
  if (jobs.length === 0) {
    return
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const sourceKeys = jobs.map((job) => job.sourceObjectKey)
  const rows = yield* db.use((d) =>
    d
      .update(resources)
      .set({ deletedAt: now })
      .where(
        and(
          inArray(resources.objectKey, sourceKeys),
          eq(resources.purpose, 'import_source'),
          isNull(resources.deletedAt),
        ),
      )
      .returning({
        id: resources.id,
        objectKey: resources.objectKey,
        createdAt: resources.createdAt,
      }),
  )
  const sourcesByKey = new Map(rows.map((row) => [row.objectKey, row]))
  yield* db.use((d) =>
    d
      .insert(storageDeleteQueue)
      .values(
        jobs.map((job) => {
          const source = sourcesByKey.get(job.sourceObjectKey)
          const uploadExpiresAt = (source?.createdAt ?? now).add({
            minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES,
          })
          return {
            objectKey: job.sourceObjectKey,
            resourceId: source?.id ?? job.sourceResourceId,
            reason: 'import_terminal',
            nextRetryAt: Temporal.Instant.compare(uploadExpiresAt, now) > 0 ? uploadExpiresAt : now,
          }
        }),
      )
      .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
  )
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

export const claimImportSourceTicketAtomicRepo = Effect.fnUntraced(function* (
  input: ImportSourceTicketClaim & {
    readonly etag: string | null
    readonly versionId: string | null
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
  if (claimed) {
    return outcome('claimed')
  }
  const result = yield* inspectImportSourceTicketRepo(input)
  // 即使查询时已出现新凭证，也只有条件更新成功才算本次认领成功。
  return result.status === 'available' ? outcome('not_owned_or_missing') : result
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
        errorMessage: null,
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
  yield* queueImportJobSources([job])
  return { job, errorResourceId }
})

/**
 * 条件原子回写导入任务失败态（仅 `running -> failed`）。
 * 返回是否真正发生状态跃迁：已进入终态（0 行命中）返回 `false`，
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
            sourceObjectKey: importJobs.sourceObjectKey,
            sourceResourceId: importJobs.sourceResourceId,
          }),
      )
      yield* queueImportJobSources(rows)
      return rows.length > 0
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
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: importJobs.id })
      .from(importJobs)
      .where(and(eq(importJobs.status, 'pending'), lt(importJobs.updatedAt, staleBefore)))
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
            sourceObjectKey: importJobs.sourceObjectKey,
            sourceResourceId: importJobs.sourceResourceId,
          })
      })
      yield* queueImportJobSources(rows)
      return rows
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

export const lockActiveImportDepartmentRepo = Effect.fnUntraced(function* (code: string) {
  const db = yield* DbService
  const [department] = yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(
        and(
          eq(departments.code, code),
          eq(departments.status, 'active'),
          isNull(departments.deletedAt),
        ),
      )
      .for('share'),
  )
  return department ?? null
})

/**
 * 按角色编码批量加载启用中的角色（含数据范围、权限点及其 CUSTOM 部门集合，供 Worker 防提权校验）。
 * `customDepartmentIds` 仅统计未软删部门，确保授予 `CUSTOM` 角色时不会越出操作者可见范围。
 */
export const lockActiveRolesByCodesRepo = Effect.fnUntraced(function* (codes: readonly string[]) {
  const uniqueCodes = [...new Set(codes)]
  if (uniqueCodes.length === 0) {
    return []
  }
  const db = yield* DbService
  const roleRows = yield* db.use((d) =>
    d
      .select({
        id: roles.id,
        code: roles.code,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
      })
      .from(roles)
      .where(
        and(inArray(roles.code, uniqueCodes), eq(roles.status, 'active'), isNull(roles.deletedAt)),
      )
      .orderBy(asc(roles.id))
      .for('share'),
  )
  if (roleRows.length === 0) {
    return []
  }

  const departmentRows = yield* db.use((d) =>
    d
      .select({ roleId: roleDepartments.roleId, departmentId: roleDepartments.departmentId })
      .from(roleDepartments)
      .innerJoin(departments, eq(roleDepartments.departmentId, departments.id))
      .where(
        and(
          inArray(
            roleDepartments.roleId,
            roleRows.map((row) => row.id),
          ),
          isNull(departments.deletedAt),
        ),
      ),
  )
  const customDepartmentsByRole = new Map<string, string[]>()
  for (const row of departmentRows) {
    const bucket = customDepartmentsByRole.get(row.roleId) ?? []
    bucket.push(row.departmentId)
    customDepartmentsByRole.set(row.roleId, bucket)
  }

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

/**
 * 在单行事务内插入导入用户、凭据账号与角色绑定。
 * 由外层 `service.ts` 为每一行单独开事务，使重复邮箱/用户名仅让该行失败而非整批回滚。
 */
export const insertImportedUserRepo = Effect.fnUntraced(function* (input: {
  readonly username: string
  readonly name: string
  readonly email: string | null
  readonly passwordHash: string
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
        username: input.username,
        displayUsername: input.username,
        name: input.name,
        email: input.email,
        departmentId: input.departmentId,
        status: input.status,
        isSuperAdmin: false,
        mustChangePassword: true,
        emailVerified: false,
        createdAt: instantToDate(now),
        updatedAt: instantToDate(now),
      })
      .returning({ id: users.id }),
  )
  const user = yield* requireReturningRow(userRows, '导入用户')

  yield* db.use((d) =>
    d.insert(accounts).values({
      accountId: user.id,
      providerId: 'credential',
      userId: user.id,
      password: input.passwordHash,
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
