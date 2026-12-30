import { defineMeta, oc } from '@orpc/contract'
import { getOpenAPIMeta, openapi, type OpenAPIMeta } from '@orpc/openapi'

import { type Permission } from '#permissions'
import { type AuthenticatedContractScope, type PublicContractScope } from '#scopes'

import { pickOrpcErrors } from './errors.ts'

export type PermissionKey = Permission | 'self'

export type StepUp = 'required' | 'always' | 'mfa'

interface IdentityOptions {
  /** 延迟解析身份时跳过主体缓存。危险操作复验始终使用最新身份。 */
  readonly freshIdentity?: true
  /** 强制改密或绑定验证器期间，仅允许完成账号设置所需的本人接口。 */
  readonly allowDuringAccountSetup?: true
}

export type AccessMeta =
  | {
      readonly auth: 'public'
      readonly scope: PublicContractScope
    }
  | (IdentityOptions & {
      readonly auth: 'authenticated'
      readonly scope: AuthenticatedContractScope
      readonly permission: PermissionKey
      readonly stepUp?: StepUp
    })

const [accessMeta, getAccessMeta] = defineMeta(
  'verluma:access',
  (incoming: AccessMeta, _current: AccessMeta | undefined) => incoming,
)

export { accessMeta, getAccessMeta, getOpenAPIMeta }

const FORBIDDEN_PATH_PREFIXES = ['/api', '/v1'] as const

/**
 * 构造 OpenAPI 路由元数据并强制校验相对路径红线：
 * 路径必须以 `/` 开头，严禁硬编码 `/api` 或 `/v1` 前缀。
 */
export function contractRoute(meta: OpenAPIMeta & { readonly path: `/${string}` }) {
  for (const forbidden of FORBIDDEN_PATH_PREFIXES) {
    if (meta.path === forbidden || meta.path.startsWith(`${forbidden}/`)) {
      throw new Error(`契约路由路径 "${meta.path}" 必须为相对路径，严禁包含 "${forbidden}" 前缀`)
    }
  }
  return openapi(meta)
}

const PUBLIC_BASE_ERRORS = pickOrpcErrors([
  'BAD_REQUEST',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'RATE_LIMITED',
  'INTERNAL_SERVER_ERROR',
])

const AUTH_BASE_ERRORS = pickOrpcErrors([
  'BAD_REQUEST',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'SESSION_EXPIRED',
  'FORBIDDEN',
  'DATA_SCOPE_DENIED',
  'ACCOUNT_DISABLED',
  'PASSWORD_CHANGE_REQUIRED',
  'TWO_FACTOR_REQUIRED',
  'NOT_FOUND',
  'RATE_LIMITED',
  'INTERNAL_SERVER_ERROR',
])

export const publicProcedure = oc
  .errors(PUBLIC_BASE_ERRORS)
  .meta(accessMeta({ auth: 'public', scope: 'public' }))

/** 通用受保护过程工厂：按作用域自动投影 `AccessMeta`，新增受保护端时无需再写专用工厂 */
export function scopedProcedure<TScope extends AuthenticatedContractScope>(
  scope: TScope,
  permission: PermissionKey,
  identity?: IdentityOptions,
) {
  return oc
    .errors(AUTH_BASE_ERRORS)
    .meta(accessMeta({ ...identity, auth: 'authenticated', scope, permission }))
}

export function clientProcedure(permission: PermissionKey, identity?: IdentityOptions) {
  return scopedProcedure('client', permission, identity)
}

export function adminProcedure(
  permission: PermissionKey,
  options?: IdentityOptions & { readonly stepUp?: StepUp },
) {
  if (!options?.stepUp) {
    return scopedProcedure('admin', permission, options)
  }
  return scopedProcedure('admin', permission)
    .errors(pickOrpcErrors(['STEP_UP_REQUIRED']))
    .meta(accessMeta({ ...options, auth: 'authenticated', scope: 'admin', permission }))
}
