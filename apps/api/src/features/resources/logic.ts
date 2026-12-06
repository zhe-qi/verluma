import { match } from 'ts-pattern'

import { createRowMapper } from '#shared/row-types'
import {
  BYTES_PER_MIB,
  DEFAULT_UPLOAD_MAX_MB,
  parseConfiguredUploadMaxMb,
} from '#shared/upload-limit'
import {
  ResourceSchema,
  type ParamValueType,
  type Resource,
  type ResourceUploadStatus,
} from '@verluma/contract'
import { type ResourceDownloadDisposition, type ResourcePurpose } from '@verluma/contract/enums'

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

/**
 * 纯函数核心：解析 `sys.upload_max_mb` 系统参数为允许上传的最大字节数。
 * 仅在参数行缺失时回退默认 20 MiB；已有参数值非法或越界时返回 `null` 触发 fail-closed 拒绝签发。
 */
export function parseUploadMaxBytes(
  param: { readonly value: string; readonly valueType: ParamValueType } | undefined,
): number | null {
  if (param === undefined) {
    return DEFAULT_UPLOAD_MAX_MB * BYTES_PER_MIB
  }
  const mb = parseConfiguredUploadMaxMb(param.value, param.valueType)
  return mb === null ? null : mb * BYTES_PER_MIB
}

export function resolveSafeDownloadDisposition(
  _mimeType: string,
  _requested: ResourceDownloadDisposition,
): 'attachment' {
  // 直传文件的内容未经过服务端校验，声明的 MIME 不能作为内联依据。
  return 'attachment'
}

export interface ResourceAccessTarget {
  readonly objectKey: string
  readonly ownerId: string | null
  readonly purpose?: ResourcePurpose
}

/** 历史键只允许映射到已知用途，旧任务产物仍须经过任务下载鉴权。 */
export function resolveResourcePurpose(
  target: Pick<ResourceAccessTarget, 'objectKey' | 'purpose'>,
): ResourcePurpose | null {
  if (target.purpose && target.purpose !== 'general') {
    return target.purpose
  }
  const [prefix, category] = target.objectKey.split('/', 2)
  return match(prefix)
    .with('uploads', () => 'general' as const)
    .with('avatars', () => 'avatar' as const)
    .with('exports', () => 'export_artifact' as const)
    .with('imports', () =>
      category === 'sources' ? ('import_source' as const) : ('import_error_report' as const),
    )
    .otherwise(() => null)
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
  const purpose = resolveResourcePurpose(target)
  if (purpose === null || purpose === 'import_source' || purpose === 'avatar') {
    return { kind: 'deny_resource' }
  }
  if (purpose === 'general') {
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
  const purpose = resolveResourcePurpose(target)
  if (purpose === null || purpose === 'import_source' || purpose === 'avatar') {
    return { kind: 'deny_resource' }
  }
  if (target.ownerId === user.id) {
    return { kind: 'allow' }
  }
  if (purpose !== 'general') {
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
