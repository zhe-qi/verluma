import { Context } from 'effect'

import { type Permission } from '@verluma/authz/actions'
import { type DataScopeType } from '@verluma/contract/enums'

interface AuthenticatedPrincipal {
  readonly id: string
  readonly email: string | null
  readonly name: string
  readonly username?: string | null
  /** 默认写入归属。任职本身不产生操作权限。 */
  readonly departmentId: string | null
  readonly departmentIds?: readonly string[]
  readonly departmentName?: string | null
  readonly isSuperAdmin: boolean
  readonly isDisabled: boolean
  /** 由企业身份来源托管的账号不得使用本地口令通道。 */
  readonly enterpriseManaged?: boolean
  /** 首次登录或管理员重置密码后强制修改密码；缺省视为无需强制修改 */
  readonly mustChangePassword?: boolean
  /** Better Auth 两步验证是否已开启；缺省视为未开启 */
  readonly twoFactorEnabled?: boolean
  readonly roles: ReadonlyArray<{
    /** 角色不可变主键（UUIDv7），Cedar 实体 uid 唯一允许使用的标识符 */
    readonly id: string
    readonly code: string
    /** 同一角色可有多条独立授权。子树只属于这条授权，不与其他任职共享。 */
    readonly departmentId?: string | null
    readonly source?: string
    readonly sourceId?: string
    readonly subtreeDepartmentIds?: readonly string[]
    readonly permissions: readonly Permission[]
    readonly dataScope: DataScopeType
    readonly customDepartmentIds: readonly string[]
    readonly scopeOverrides: readonly {
      readonly permission: Permission
      readonly dataScope: DataScopeType
      readonly customDepartmentIds: readonly string[]
    }[]
  }>
}

export interface RequestContext {
  readonly traceId: string
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly authMode: 'cookie' | 'bearer' | 'public'
  readonly sessionId: string | null
  /** 管理端请求携带 Cookie，且没有可覆盖会话的 Authorization 头。 */
  readonly cookieOnly?: boolean
  readonly stepUpProof?: string
  readonly user: AuthenticatedPrincipal | null
}

/** 已认证且通过禁用态校验的请求主体，供 oRPC 中间件、Service 与数据范围守卫共享。 */
export type AuthenticatedUser = NonNullable<RequestContext['user']>

/**
 * 基于 Effect v4 `Context.Reference` 的每请求上下文（承载 traceId、客户端元信息与已认证主体）。
 */
export const CurrentRequestContext = Context.Reference<RequestContext | undefined>(
  '@verluma/api/CurrentRequestContext',
  {
    defaultValue: () => undefined,
  },
)

/**
 * 当前请求的已认证主体（Effect v4 `Context.Service`，**无默认值**）。
 *
 * 无默认值使其显式进入 Effect `R` 通道：只有经过 `requireAuthMiddleware` 注入的已认证上下文
 * 才能 `yield* CurrentActor`，`public` 路由若误调用已认证 Service 会在编译期直接报错。
 */
export class CurrentActor extends Context.Service<CurrentActor, AuthenticatedUser>()(
  '@verluma/api/CurrentActor',
) {}
