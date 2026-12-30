import { and, asc, desc, eq, ilike, inArray, isNull, like, lte, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { requireReturningRow, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { UPLOAD_MAX_MB_PARAM_KEY } from '#shared/upload-limit'
import { escapeLike, type ListResourcesInput } from '@verluma/contract'
import { type ResourcePurpose, type ResourceVisibility } from '@verluma/contract/enums'
import {
  params as sysParams,
  resources,
  storageDeleteQueue,
  storageMultipartUploads,
} from '@verluma/db/schema'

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
  downloadablePurposes: readonly ResourcePurpose[],
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: resources.departmentId,
    ownerIdCol: resources.ownerId,
  })
  const whereClause = and(
    isNull(resources.deletedAt),
    scopeFilter,
    or(
      eq(resources.purpose, 'general'),
      and(
        inArray(resources.purpose, [...downloadablePurposes]),
        actor.isSuperAdmin ? undefined : eq(resources.ownerId, actor.id),
      ),
    ),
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
        row: {
          id: resources.id,
          purpose: resources.purpose,
          createdAt: resources.createdAt,
          updatedAt: resources.updatedAt,
          objectKey: resources.objectKey,
          originalName: resources.originalName,
          mimeType: resources.mimeType,
          sizeBytes: resources.sizeBytes,
          visibility: resources.visibility,
          status: resources.status,
          checksumSha256: resources.checksumSha256,
        },
        totalCount: windowTotalCountSql(),
      })
      .from(resources)
      .where(whereClause)
      .orderBy(orderExpr, asc(resources.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(resources, whereClause)),
  )
})

export const findResourceByIdRepo = Effect.fnUntraced(function* (
  id: string,
  options?: { readonly forUpdate: true },
) {
  const db = yield* DbService
  const rows = yield* db.use((d) => {
    const query = d
      .select()
      .from(resources)
      .where(and(eq(resources.id, id), isNull(resources.deletedAt)))
      .limit(1)
    return options?.forUpdate ? query.for('update') : query
  })
  return rows[0] ?? null
})

/** 读取 `sys.upload_max_mb` 系统参数（缺失返回 `undefined`，已有行返回完整值与类型供 fail-closed 校验） */
export const readUploadMaxMbParamRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ value: sysParams.value, valueType: sysParams.valueType })
      .from(sysParams)
      .where(eq(sysParams.key, UPLOAD_MAX_MB_PARAM_KEY))
      .limit(1),
  )
  return row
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
  const now = yield* currentInstant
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
        purpose: 'general',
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
  readonly versionId: string | null
  readonly actorId: string
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(resources)
      .set({
        status: 'uploaded',
        etag: params.etag,
        versionId: params.versionId,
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
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(resources)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(resources.id, id), isNull(resources.deletedAt)))
      .returning({ id: resources.id, objectKey: resources.objectKey }),
  )
  return rows[0] ?? null
})

export const enqueueStorageDeleteRepo = Effect.fnUntraced(function* (input: {
  readonly objectKey: string
  readonly reason: string
  readonly resourceId: string | null
  readonly nextRetryAt: Temporal.Instant
}) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .insert(storageDeleteQueue)
      .values(input)
      .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
  )
})

export const deleteStorageQueueByKeyRepo = Effect.fnUntraced(function* (
  deletion:
    | {
        readonly kind: 'immediate'
        readonly objectKey: string
        readonly startedAt: Temporal.Instant
      }
    | { readonly kind: 'claimed'; readonly claim: StorageDeleteClaim },
) {
  const db = yield* DbService
  const where = match(deletion)
    .with({ kind: 'immediate' }, ({ objectKey, startedAt }) =>
      and(
        eq(storageDeleteQueue.objectKey, objectKey),
        lte(storageDeleteQueue.nextRetryAt, startedAt),
      ),
    )
    .with({ kind: 'claimed' }, ({ claim }) => storageDeleteClaimFilter(claim))
    .exhaustive()
  yield* db.use((d) => d.delete(storageDeleteQueue).where(where))
})

interface StorageDeleteClaim {
  readonly id: string
  readonly objectKey: string
  readonly leaseUntil: string
}

function storageDeleteClaimFilter(claim: StorageDeleteClaim) {
  return and(
    eq(storageDeleteQueue.id, claim.id),
    eq(storageDeleteQueue.objectKey, claim.objectKey),
    sql`${storageDeleteQueue.nextRetryAt} = ${claim.leaseUntil}::timestamptz`,
  )
}

/** 领取事务只更新租约，存储请求在提交后执行。进程退出时，租约到期后可重新领取。 */
export const claimDueStorageDeletesRepo = Effect.fnUntraced(function* (limit: number) {
  const db = yield* DbService
  const now = yield* currentInstant
  const leaseUntil = now.add({ minutes: 5 }).toString()
  return yield* db.executeRows<StorageDeleteClaim>(sql`
    with candidates as (
      select id from ${storageDeleteQueue}
      where next_retry_at <= ${now.toString()}::timestamptz
      order by next_retry_at, id limit ${limit} for update skip locked
    )
    update ${storageDeleteQueue} q set next_retry_at = ${leaseUntil}::timestamptz
    from candidates c where q.id = c.id
    returning q.id, q.object_key as "objectKey", ${leaseUntil}::text as "leaseUntil"
  `)
})

export const markStorageDeleteRetryRepo = Effect.fnUntraced(function* (
  claim: StorageDeleteClaim,
  errorCode: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) =>
    d
      .update(storageDeleteQueue)
      .set({
        attempts: sql`${storageDeleteQueue.attempts} + 1`,
        nextRetryAt: sql`${now.toString()}::timestamptz + interval '1 minute' * power(2, least(${storageDeleteQueue.attempts}, 8))`,
        // 只保存应用错误码，避免将对象存储响应、URL 或凭据写入数据库。
        lastError: errorCode,
      })
      .where(storageDeleteClaimFilter(claim)),
  )
})

export const reapOrphanPendingResourcesRepo = Effect.fnUntraced(function* (
  before: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.executeRows<{ id: string }>(sql`
    with candidates as (
      select id from ${resources}
      where purpose = 'general' and status = 'pending' and deleted_at is null
        and created_at < ${before.toString()}::timestamptz
      order by created_at, id limit ${limit} for update skip locked
    ), reaped as (
      update ${resources} r set deleted_at = ${now.toString()}::timestamptz
      from candidates c where r.id = c.id returning r.id, r.object_key
    ), queued as (
      insert into ${storageDeleteQueue} (object_key, resource_id, reason, next_retry_at)
      select object_key, id, 'expired_general_upload', ${now.toString()}::timestamptz from reaped
      on conflict (object_key) do nothing
    )
    select id from reaped
  `)
})

export const claimStaleMultipartRepo = Effect.fnUntraced(function* (limit: number) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.executeRows<{ id: string; object_key: string; upload_id: string }>(sql`
    with due as (
      select id from ${storageMultipartUploads} where next_retry_at<=${now.toString()}::timestamptz
        order by next_retry_at,id limit ${limit} for update skip locked
    )
    update ${storageMultipartUploads} as u set next_retry_at=${now.add({ minutes: 5 }).toString()}::timestamptz
    from due where u.id=due.id returning u.id,u.object_key,u.upload_id`)
})

export const removeMultipartRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  yield* db.use((d) => d.delete(storageMultipartUploads).where(eq(storageMultipartUploads.id, id)))
})
