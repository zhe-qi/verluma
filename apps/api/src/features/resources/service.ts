import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { strongObjectEtag } from '#infra/storage-object'
import {
  DEFAULT_UPLOAD_TTL_SECONDS,
  normalizeObjectEtag,
  StorageService,
} from '#infra/storage.layer'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import {
  assertDataScopeAccess,
  toAuthzPrincipalSlice,
  type AuthenticatedUser,
} from '#shared/data-scope/access'
import { canAccessRow, resolveDataScope } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { CurrentActor } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  buildOffsetPage,
  type ConfirmUploadInput,
  type ListResourcesInput,
  type PresignDownloadInput,
  type PresignUploadInput,
  type Resource,
} from '@verluma/contract'
import { type ResourcePurpose } from '@verluma/contract/enums'

import {
  canConfirmResourceUpload,
  evaluateClientResourceAccess,
  evaluateResourceAccess,
  evaluateResourceDownload,
  isAllowedUploadMimeType,
  parseUploadMaxBytes,
  toResource,
  type ResourceAccessAction,
  type ResourceSurface,
} from './logic.ts'
import {
  confirmResourceUploadAtomicRepo,
  createPendingResourceRepo,
  enqueueStorageDeleteRepo,
  findResourceByIdRepo,
  listResourcesRepo,
  readUploadMaxMbParamRepo,
  softDeleteResourceRepo,
} from './repo.ts'
import { deleteQueuedObjectImmediately } from './tasks.ts'

/** 行级鉴权所需的用途、可见性与归属列。 */
type ResourceAccessRow = Pick<Resource, 'visibility'> & {
  readonly purpose: ResourcePurpose
  readonly departmentId: string | null
  readonly ownerId: string | null
}

function assertResourceAccess(
  user: AuthenticatedUser,
  row: ResourceAccessRow,
  downloadable: boolean,
  surface: ResourceSurface,
  action: ResourceAccessAction,
) {
  const decision =
    surface === 'client'
      ? evaluateClientResourceAccess(user, row, action, downloadable)
      : evaluateResourceAccess(user, row, downloadable)
  return match(decision)
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'data_scope' }, () =>
      assertDataScopeAccess(user, action === 'download' ? 'resource:read' : 'resource:write', {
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
  const registry = yield* ModuleRegistry
  const { rows, total } = yield* listResourcesRepo(
    input,
    resolveDataScope(user, 'resource:read'),
    user,
    [...registry.resourceDownloaders.keys()],
  )
  return buildOffsetPage({
    items: rows.map((row) => ({ ...toResource(row), managedByModule: row.purpose !== 'general' })),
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
  const registry = yield* ModuleRegistry
  yield* assertResourceAccess(
    user,
    row,
    registry.resourceDownloaders.has(row.purpose),
    'admin',
    'download',
  )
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
  const maxSizeBytes = parseUploadMaxBytes(yield* readUploadMaxMbParamRepo())
  if (maxSizeBytes === null) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '系统参数 sys.upload_max_mb 配置非法，已拒绝签发上传链接',
    })
  }
  const storage = yield* StorageService
  const signed = yield* storage.presignUpload({
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    maxSizeBytes,
    checksumSha256: input.checksumSha256,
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

const prepareConfirmation = Effect.fnUntraced(function* (
  input: ConfirmUploadInput,
  surface: ResourceSurface,
) {
  const user = yield* CurrentActor
  const storage = yield* StorageService
  const existing = yield* findResourceByIdRepo(input.id)
  if (!existing) {
    return yield* appError('NOT_FOUND', { resource: '文件资源' })
  }
  if (existing.purpose !== 'general') {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '文件资源' })
  }

  yield* assertResourceAccess(user, existing, false, surface, 'confirm')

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
      reason:
        surface === 'client'
          ? `对象存储文件大小不匹配（预期 ${existing.sizeBytes}B，实测 ${head.contentLength}B）`
          : '对象存储文件大小与登记值不匹配',
    })
  }

  const etag = strongObjectEtag(head.etag)
  if (!etag && !head.versionId) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '无法绑定上传文件的对象版本' })
  }
  if (input.etag && normalizeObjectEtag(input.etag) !== etag) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '对象存储文件 ETag 不匹配' })
  }

  if (existing.checksumSha256) {
    let checksum = head.checksumSha256
    if (!checksum) {
      // 存储未返回整文件摘要时，逐块校验，避免在 API 内存中拼接整个上传文件。
      checksum = yield* storage.downloadTo({
        objectKey: existing.objectKey,
        sizeBytes: existing.sizeBytes,
        maxBytes: existing.sizeBytes,
        etag,
        versionId: head.versionId ?? null,
        write: async () => {},
      })
    }
    if (checksum.toLowerCase() !== existing.checksumSha256.toLowerCase()) {
      return yield* appError('UNPROCESSABLE_ENTITY', {
        reason: '对象存储文件 SHA-256 校验和不匹配',
      })
    }
  }

  const confirm = confirmResourceUploadAtomicRepo({
    id: input.id,
    etag,
    versionId: head.versionId ?? null,
    actorId: user.id,
  }).pipe(
    Effect.flatMap((updated) =>
      updated
        ? Effect.succeed(updated)
        : appError('STATE_TRANSITION_CONFLICT', {
            resource: '文件资源',
            from: existing.status,
            to: 'uploaded',
          }),
    ),
  )
  return { confirm, actorId: user.id, objectKey: existing.objectKey }
})

export const confirmClientResourceUpload = Effect.fn('resources.confirmClientUpload')(function* (
  input: ConfirmUploadInput,
) {
  const { confirm } = yield* prepareConfirmation(input, 'client')
  return toResource(yield* confirm)
})

export const confirmResourceUpload = Effect.fn('resources.confirmUpload')(function* (
  input: ConfirmUploadInput,
) {
  const { confirm, actorId, objectKey } = yield* prepareConfirmation(input, 'admin')
  // 对象存储检查期间可能发生撤权。与删除统一按资源、主体的顺序加锁后复核。
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const locked = yield* findResourceByIdRepo(input.id, { forUpdate: true })
      if (!locked || locked.purpose !== 'general' || locked.objectKey !== objectKey) {
        return yield* appError('NOT_FOUND', { resource: '文件资源' })
      }
      const actor = yield* lockApprovalBusinessActor(actorId, 'resource:write')
      yield* assertResourceAccess(actor, locked, false, 'admin', 'confirm')
      const updated = yield* confirm
      if (canAccessRow(actor, 'resource:read', updated)) {
        const authz = yield* AuthzService
        const decision = yield* authz.evaluate({
          principal: toAuthzPrincipalSlice(actor),
          action: 'resource:read',
          resource: GLOBAL_RESOURCE,
        })
        if (decision.allowed && !decision.errors.length) {
          return toResource(updated)
        }
      }
      return { id: updated.id }
    }),
  )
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
  if (row.purpose !== 'general') {
    const registry = yield* ModuleRegistry
    const download = registry.resourceDownloaders.get(row.purpose)
    if (!download) {
      return yield* appError('FORBIDDEN', { action: 'resource:read' })
    }
    yield* assertResourceAccess(user, row, true, surface, 'download')
    const { resourceId, downloadUrl, expiresAt } = yield* download(row.id)
    return { resourceId, downloadUrl, expiresAt }
  }
  yield* assertResourceAccess(user, row, false, surface, 'download')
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
  // 未启用对象版本控制时，下载前通过 HeadObject 核对已确认的 ETag，防止无版本对象被覆盖后静默下发篡改内容
  if (!row.versionId) {
    const head = yield* storage.headObject(row.objectKey)
    if (!head) {
      return yield* appError('NOT_FOUND', { resource: '文件资源' })
    }
    const etag = strongObjectEtag(row.etag)
    if (!etag || head.contentLength !== row.sizeBytes || strongObjectEtag(head.etag) !== etag) {
      return yield* appError('STATE_TRANSITION_CONFLICT', {
        resource: '文件资源',
        from: 'uploaded',
        to: 'downloaded',
      })
    }
  }
  const signed = yield* storage.presignDownload({
    objectKey: row.objectKey,
    filename: row.originalName,
    disposition: safeDisposition,
    responseContentType: 'application/octet-stream',
    ...(row.versionId ? { versionId: row.versionId } : {}),
  })
  return {
    resourceId: row.id,
    downloadUrl: signed.downloadUrl,
    expiresAt: signed.expiresAt,
  }
})

export const compensateUnregisteredObject = Effect.fnUntraced(function* (objectKey: string) {
  const storage = yield* StorageService
  yield* storage.deleteObject(objectKey, { purgeVersions: true }).pipe(
    Effect.catchCause(() =>
      Effect.gen(function* () {
        const nextRetryAt = yield* currentInstant
        yield* enqueueStorageDeleteRepo({
          objectKey,
          resourceId: null,
          reason: 'artifact_compensation',
          nextRetryAt,
        })
      }).pipe(
        Effect.catch((error) =>
          Effect.logError('未登记对象的补偿删除与入队均失败', { objectKey, code: error.code }),
        ),
      ),
    ),
  )
}, Effect.uninterruptible)

export const removeResource = Effect.fn('resources.remove')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const storage = yield* StorageService
  const audit = yield* AuditService

  yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findResourceByIdRepo(id, { forUpdate: true })
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '文件资源' })
      }
      const registry = yield* ModuleRegistry
      yield* assertResourceAccess(
        user,
        existing,
        registry.resourceDownloaders.has(existing.purpose),
        'admin',
        'delete',
      )
      if (existing.purpose !== 'general') {
        return yield* appError('DEPENDENCY_IN_USE', {
          resource: '文件资源',
          dependent: '所属业务模块',
        })
      }

      const actor = yield* lockApprovalBusinessActor(user.id, 'resource:write')
      yield* assertResourceAccess(actor, existing, false, 'admin', 'delete')
      const deleted = yield* softDeleteResourceRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '文件资源' })
      }
      yield* audit.record('resource', {
        action: 'resource:delete',
        resourceId: id,
        beforeSnapshot: toResource(existing),
      })
      const now = yield* currentInstant
      const uploadExpiresAt = existing.createdAt.add({ seconds: DEFAULT_UPLOAD_TTL_SECONDS })
      yield* enqueueStorageDeleteRepo({
        objectKey: deleted.objectKey,
        resourceId: deleted.id,
        reason: 'resource_removed',
        // 预签名 PUT 仍有效时保留队列，防止即时删除后同一 URL 再次上传。
        nextRetryAt: Temporal.Instant.compare(uploadExpiresAt, now) > 0 ? uploadExpiresAt : now,
      })
      yield* db.onAfterCommit(
        deleteQueuedObjectImmediately(deleted.objectKey).pipe(
          Effect.provideService(DbService, db),
          Effect.provideService(StorageService, storage),
        ),
      )
    }),
  )

  return { id, deleted: true as const }
})
