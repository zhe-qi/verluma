import { and, asc, count, desc, eq, ilike, inArray, isNull, like, notLike, or } from 'drizzle-orm'
import { Clock, Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { requireReturningRow, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { escapeLike, type ListResourcesInput } from '@verluma/contract'
import { type ResourceVisibility } from '@verluma/contract/enums'
import { resources } from '@verluma/db/schema'

import { resourceUploadSourcesFor } from './logic.ts'

const RESOURCE_SORT_COLUMNS = {
  sizeBytes: resources.sizeBytes,
  originalName: resources.originalName,
  updatedAt: resources.updatedAt,
  createdAt: resources.createdAt,
} as const

export const listResourcesRepo = Effect.fnUntraced(function* (
  input: ListResourcesInput,
  scope: DataScopePlan,
  actor: { readonly id: string; readonly isSuperAdmin: boolean },
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: resources.departmentId,
    ownerIdCol: resources.ownerId,
  })
  // 导出/导入任务产物（exports/ 与 imports/ 前缀）严格按发起人隔离，
  // 非超管禁止通过资源列表跨人查看他人导出的敏感 CSV 或含失败行数据的导入错误报告
  const privateArtifactIsolationFilter = actor.isSuperAdmin
    ? undefined
    : or(
        and(notLike(resources.objectKey, 'exports/%'), notLike(resources.objectKey, 'imports/%')),
        eq(resources.ownerId, actor.id),
      )

  const whereClause = and(
    isNull(resources.deletedAt),
    notLike(resources.objectKey, 'imports/sources/%'),
    notLike(resources.objectKey, 'avatars/%'),
    scopeFilter,
    privateArtifactIsolationFilter,
    input.visibility ? eq(resources.visibility, input.visibility) : undefined,
    input.status ? eq(resources.status, input.status) : undefined,
    input.mimeTypePrefix
      ? like(resources.mimeType, `${escapeLike(input.mimeTypePrefix)}%`)
      : undefined,
    input.keyword ? ilike(resources.originalName, `%${escapeLike(input.keyword)}%`) : undefined,
  )
  const orderCol = RESOURCE_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: resources,
        totalCount: windowTotalCountSql(),
      })
      .from(resources)
      .where(whereClause)
      .orderBy(orderExpr, asc(resources.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(resources).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const findResourceByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(resources)
      .where(and(eq(resources.id, id), isNull(resources.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

export const createPendingResourceRepo = Effect.fnUntraced(function* (params: {
  readonly objectKey: string
  readonly originalName: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly visibility: ResourceVisibility
  readonly checksumSha256: string | null
  readonly ownerId: string
  readonly departmentId: string | null
}) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .insert(resources)
      .values({
        objectKey: params.objectKey,
        originalName: params.originalName,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
        visibility: params.visibility,
        status: 'pending',
        checksumSha256: params.checksumSha256,
        ownerId: params.ownerId,
        departmentId: params.departmentId,
        createdBy: params.ownerId,
        updatedBy: params.ownerId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '文件资源')
})

/**
 * 条件原子状态跃迁（`pending -> uploaded`）：严禁先查后改，0 行返回由 Service 抛 `409 STATE_TRANSITION_CONFLICT`。
 */
export const confirmResourceUploadAtomicRepo = Effect.fnUntraced(function* (params: {
  readonly id: string
  readonly etag: string | null
  readonly actorId: string
}) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .update(resources)
      .set({
        status: 'uploaded',
        etag: params.etag,
        updatedBy: params.actorId,
        updatedAt: now,
      })
      .where(
        and(
          eq(resources.id, params.id),
          inArray(resources.status, [...resourceUploadSourcesFor('uploaded')]),
          isNull(resources.deletedAt),
        ),
      )
      .returning(),
  )
  return rows[0] ?? null
})

export const softDeleteResourceRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .update(resources)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(resources.id, id), isNull(resources.deletedAt)))
      .returning({ id: resources.id, objectKey: resources.objectKey }),
  )
  return rows[0] ?? null
})
