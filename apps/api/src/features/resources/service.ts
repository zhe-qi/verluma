import { Cause, Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { StorageService } from '#infra/storage.layer'
import { assertDataScopeAccess, type AuthenticatedUser } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import {
  buildOffsetPage,
  type ConfirmUploadInput,
  type ListResourcesInput,
  type PresignDownloadInput,
  type PresignUploadInput,
  type Resource,
} from '@verluma/contract'
import { CurrentWideEvent } from '@verluma/runtime'

import { presignExportResourceDownload } from '../exports/service.ts'
import { presignImportResourceDownload } from '../imports/service.ts'
import {
  canConfirmResourceUpload,
  evaluateClientResourceAccess,
  evaluateResourceAccess,
  evaluateResourceDownload,
  isAllowedUploadMimeType,
  toResource,
  type ResourceAccessAction,
  type ResourceSurface,
} from './logic.ts'
import {
  confirmResourceUploadAtomicRepo,
  createPendingResourceRepo,
  findResourceByIdRepo,
  listResourcesRepo,
  softDeleteResourceRepo,
} from './repo.ts'

/** 行级鉴权所需的资源切片：`objectKey` 取自契约 DTO，归属列是仅存在于 DB 的内部列 */
type ResourceAccessRow = Pick<Resource, 'objectKey' | 'visibility'> & {
  readonly departmentId: string | null
  readonly ownerId: string | null
}

function assertResourceAccess(
  user: AuthenticatedUser,
  row: ResourceAccessRow,
  surface: ResourceSurface = 'admin',
  action: ResourceAccessAction = 'download',
) {
  const decision =
    surface === 'client'
      ? evaluateClientResourceAccess(user, row, action)
      : evaluateResourceAccess(user, row)
  return match(decision)
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'data_scope' }, () =>
      assertDataScopeAccess(user, {
        resourceLabel: '文件资源',
        departmentId: row.departmentId,
        ownerId: row.ownerId,
      }),
    )
    .with({ kind: 'deny_private_artifact' }, () =>
      appError('DATA_SCOPE_DENIED', { resource: '私有任务产物' }),
    )
    .with({ kind: 'deny_resource' }, () => appError('DATA_SCOPE_DENIED', { resource: '文件资源' }))
    .exhaustive()
}

export const listResources = Effect.fn('resources.list')(function* (input: ListResourcesInput) {
  const user = yield* CurrentActor
  const { rows, total } = yield* listResourcesRepo(input, resolveDataScope(user), {
    id: user.id,
    isSuperAdmin: user.isSuperAdmin,
  })
  return buildOffsetPage({
    items: rows.map(toResource),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getResourceById = Effect.fn('resources.getById')(function* (id: string) {
  const user = yield* CurrentActor
  const row = yield* findResourceByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '文件资源' })
  }
  yield* assertResourceAccess(user, row)
  return toResource(row)
})

export const presignResourceUpload = Effect.fn('resources.presignUpload')(function* (
  input: PresignUploadInput,
) {
  const user = yield* CurrentActor
  if (!isAllowedUploadMimeType(input.mimeType)) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `不支持上传该文件类型：${input.mimeType}`,
    })
  }
  const storage = yield* StorageService
  const signed = yield* storage.presignUpload({
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
  })
  const created = yield* createPendingResourceRepo({
    objectKey: signed.objectKey,
    originalName: input.originalName,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    visibility: input.visibility,
    checksumSha256: input.checksumSha256 ?? null,
    ownerId: user.id,
    departmentId: user.departmentId,
  })

  return {
    resourceId: created.id,
    objectKey: signed.objectKey,
    uploadUrl: signed.uploadUrl,
    method: signed.method,
    headers: { ...signed.headers },
    minSizeBytes: signed.minSizeBytes,
    maxSizeBytes: signed.maxSizeBytes,
    expiresAt: signed.expiresAt,
  }
})

export const confirmResourceUpload = Effect.fn('resources.confirmUpload')(function* (
  input: ConfirmUploadInput,
  surface: ResourceSurface = 'admin',
) {
  const user = yield* CurrentActor
  const storage = yield* StorageService
  const existing = yield* findResourceByIdRepo(input.id)
  if (!existing) {
    return yield* appError('NOT_FOUND', { resource: '文件资源' })
  }
  yield* assertResourceAccess(user, existing, surface, 'confirm')

  // 先检查状态，避免已确认资源的二次请求浪费 S3 HeadObject 往返并确保返回 409 状态冲突
  if (!canConfirmResourceUpload(existing.status)) {
    return yield* appError('STATE_TRANSITION_CONFLICT', {
      resource: '文件资源',
      from: existing.status,
      to: 'uploaded',
    })
  }

  // 服务端 HeadObject 核验：确认对象已真实写入对象存储且字节大小与登记值一致
  const head = yield* storage.headObject(existing.objectKey)
  if (!head) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '对象存储中未检测到已上传文件，请先完成直传后再确认',
    })
  }
  if (head.contentLength !== existing.sizeBytes) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `对象存储文件大小不匹配（预期 ${existing.sizeBytes}B，实测 ${head.contentLength}B）`,
    })
  }

  const updated = yield* confirmResourceUploadAtomicRepo({
    id: input.id,
    etag: head.etag ?? input.etag ?? null,
    actorId: user.id,
  })
  if (!updated) {
    return yield* appError('STATE_TRANSITION_CONFLICT', {
      resource: '文件资源',
      from: existing.status,
      to: 'uploaded',
    })
  }
  return toResource(updated)
})

export const presignResourceDownload = Effect.fn('resources.presignDownload')(function* (
  input: PresignDownloadInput,
  surface: ResourceSurface = 'admin',
) {
  const user = yield* CurrentActor
  const row = yield* findResourceByIdRepo(input.id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '文件资源' })
  }
  yield* assertResourceAccess(user, row, surface, 'download')
  if (row.objectKey.startsWith('exports/')) {
    const { resourceId, downloadUrl, expiresAt } = yield* presignExportResourceDownload(row.id)
    return { resourceId, downloadUrl, expiresAt }
  }
  if (row.objectKey.startsWith('imports/reports/')) {
    const { resourceId, downloadUrl, expiresAt } = yield* presignImportResourceDownload(row.id)
    return { resourceId, downloadUrl, expiresAt }
  }
  const safeDisposition = yield* match(evaluateResourceDownload(row, input.disposition))
    .with({ kind: 'allow' }, ({ disposition }) => Effect.succeed(disposition))
    .with({ kind: 'not_uploaded' }, ({ from, to }) =>
      appError('STATE_TRANSITION_CONFLICT', {
        resource: '文件资源',
        from,
        to,
      }),
    )
    .exhaustive()

  const storage = yield* StorageService
  const signed = yield* storage.presignDownload({
    objectKey: row.objectKey,
    filename: row.originalName,
    disposition: safeDisposition,
    responseContentType: 'application/octet-stream',
  })
  return {
    resourceId: row.id,
    downloadUrl: signed.downloadUrl,
    expiresAt: signed.expiresAt,
  }
})

export const removeResource = Effect.fn('resources.remove')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const storage = yield* StorageService
  const audit = yield* AuditService
  const wideEvent = yield* CurrentWideEvent

  yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findResourceByIdRepo(id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '文件资源' })
      }
      yield* assertResourceAccess(user, existing)

      const deleted = yield* softDeleteResourceRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '文件资源' })
      }
      yield* audit.record('resource', {
        action: 'resource:delete',
        resourceId: id,
        beforeSnapshot: toResource(existing),
      })
      // 薄事务原则：S3 删除移出事务，由提交后钩子异步清理；失败记录到宽事件便于后续巡检补偿
      yield* db.onAfterCommit(
        storage.deleteObject(deleted.objectKey).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              wideEvent?.addField('s3CleanupFailedKey', deleted.objectKey)
              wideEvent?.addField('s3CleanupError', Cause.pretty(cause))
            }),
          ),
        ),
      )
    }),
  )

  return { id, deleted: true as const }
})
