import { match } from 'ts-pattern'

import { createRowMapper } from '#shared/row-types'
import { ResourceSchema, type Resource, type ResourceUploadStatus } from '@verluma/contract'
import { type ResourceDownloadDisposition } from '@verluma/contract/enums'

/** 纯函数核心：资源行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toResource = createRowMapper(ResourceSchema, ['createdAt', 'updatedAt'])

/** 资源上传状态机：`pending` 仅可跃迁到 `uploaded`，`uploaded` 为终态 */
const RESOURCE_UPLOAD_TRANSITIONS = {
  pending: ['uploaded'],
  uploaded: [],
} as const satisfies Record<ResourceUploadStatus, readonly ResourceUploadStatus[]>

/**
 * 列出允许跃迁到目标状态的前置状态。
 * 条件原子 SQL 谓词与壳层 `409` 判定共用本表，避免两处各写一份状态字符串。
 */
export function resourceUploadSourcesFor(
  target: ResourceUploadStatus,
): readonly ResourceUploadStatus[] {
  const entries = Object.entries(RESOURCE_UPLOAD_TRANSITIONS) as Array<
    [ResourceUploadStatus, readonly ResourceUploadStatus[]]
  >
  return entries.filter(([, targets]) => targets.includes(target)).map(([from]) => from)
}

/**
 * 纯函数核心：仅状态机表声明的前置状态可确认上传。
 * 壳层 `409` 判定与条件原子 SQL 谓词共用 `RESOURCE_UPLOAD_TRANSITIONS`，杜绝状态字符串两处漂移。
 */
export function canConfirmResourceUpload(status: ResourceUploadStatus): boolean {
  return resourceUploadSourcesFor('uploaded').includes(status)
}

/**
 * 允许上传的安全 MIME 白名单（明确拒绝 text/html、image/svg+xml、可执行脚本等存储型 XSS/恶意载体）。
 */
const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'audio/mpeg',
  'video/mp4',
  'application/octet-stream',
])

export function isAllowedUploadMimeType(mimeType: string): boolean {
  const normalized = mimeType.trim().toLowerCase()
  return ALLOWED_UPLOAD_MIME_TYPES.has(normalized)
}

export function resolveSafeDownloadDisposition(
  _mimeType: string,
  _requested: ResourceDownloadDisposition,
): 'attachment' {
  // 直传文件的内容未经过服务端校验，声明的 MIME 不能作为内联依据。
  return 'attachment'
}

/**
 * 识别由异步任务落库的私有产物资源（`exports/` 导出文件与 `imports/` 导入错误报告），
 * 严格限定仅发起人本人或超管可访问。
 */
export function isPrivateJobArtifactKey(objectKey: string): boolean {
  return objectKey.startsWith('exports/') || objectKey.startsWith('imports/')
}

function isInternalStorageKey(objectKey: string): boolean {
  return objectKey.startsWith('imports/sources/') || objectKey.startsWith('avatars/')
}

/** 资源访问鉴权判定所需的纯输入（`objectKey` 取自契约 DTO，`ownerId` 为 DB 内部归属列） */
export interface ResourceAccessTarget {
  readonly objectKey: string
  readonly ownerId: string | null
}

export type ResourceSurface = 'admin' | 'client'
export type ResourceAccessAction = 'confirm' | 'download'

/** 资源访问决策（语义化 DU） */
export type ResourceAccessDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'data_scope' }
  | { readonly kind: 'deny_private_artifact' }
  | { readonly kind: 'deny_resource' }

/**
 * 纯函数核心：导出/导入任务产物资源仅发起人本人或超管可访问；
 * 其余资源交由壳层 `assertDataScopeAccess` 做部门 / 归属行级判定。
 */
export function evaluateResourceAccess(
  user: { readonly id: string; readonly isSuperAdmin: boolean },
  target: ResourceAccessTarget,
): ResourceAccessDecision {
  if (isInternalStorageKey(target.objectKey)) {
    return { kind: 'deny_resource' }
  }
  if (!isPrivateJobArtifactKey(target.objectKey)) {
    return { kind: 'data_scope' }
  }
  if (user.isSuperAdmin || target.ownerId === user.id) {
    return { kind: 'allow' }
  }
  return { kind: 'deny_private_artifact' }
}

export function evaluateClientResourceAccess(
  user: { readonly id: string },
  target: ResourceAccessTarget & Pick<Resource, 'visibility'>,
  action: ResourceAccessAction,
): ResourceAccessDecision {
  if (isInternalStorageKey(target.objectKey)) {
    return { kind: 'deny_resource' }
  }
  if (target.ownerId === user.id) {
    return { kind: 'allow' }
  }
  if (isPrivateJobArtifactKey(target.objectKey)) {
    return { kind: 'deny_private_artifact' }
  }
  if (action === 'download' && target.visibility === 'public') {
    return { kind: 'allow' }
  }
  return { kind: 'deny_resource' }
}

/** 资源下载资格与安全处置决策（语义化 DU，确保状态枚举变动时编译期强制补齐分支） */
export type ResourceDownloadDecision =
  | { readonly kind: 'allow'; readonly disposition: 'attachment' }
  | {
      readonly kind: 'not_uploaded'
      readonly from: ResourceUploadStatus
      readonly to: 'uploaded'
    }

/** 纯函数核心：仅 `uploaded` 状态的资源可签发下载预签名，同时计算安全 `Content-Disposition` */
export function evaluateResourceDownload(
  resource: Pick<Resource, 'status' | 'mimeType'>,
  requested: ResourceDownloadDisposition,
): ResourceDownloadDecision {
  return match(resource.status)
    .with('uploaded', () => ({
      kind: 'allow' as const,
      disposition: resolveSafeDownloadDisposition(resource.mimeType, requested),
    }))
    .with('pending', (from) => ({
      kind: 'not_uploaded' as const,
      from,
      to: 'uploaded' as const,
    }))
    .exhaustive()
}
