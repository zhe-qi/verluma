import { Context } from 'effect'

import { type Permission } from '@verluma/authz/actions'
import { type DataScopeType } from '@verluma/contract/enums'

interface AuthenticatedPrincipal {
  readonly id: string
  readonly email: string | null
  readonly name: string
  readonly username?: string | null
  readonly departmentId: string | null
  readonly departmentName?: string | null
  readonly isSuperAdmin: boolean
  readonly isDisabled: boolean
  /** 首次登录或管理员重置密码后强制修改密码；缺省视为无需强制修改 */
  readonly mustChangePassword?: boolean
  /** Better Auth 两步验证是否已开启；缺省视为未开启 */
  readonly twoFactorEnabled?: boolean
  readonly dataScope: DataScopeType
  /** 主体可见部门全集（标准部门范围 ∪ CUSTOM 扁平部门），用于行级查询与 `CUSTOM` 部门子集校验 */
  readonly visibleDepartmentIds: readonly string[]
  /**
   * 仅由 `DEPT_AND_CHILDREN` 角色展开得到的**子树闭合**可见部门集合（严格排除仅由 `CUSTOM` 带来的扁平部门）。
   * - `principal-loader` 运行时恒显式填充（无 `DEPT_AND_CHILDREN` 角色或无有效归属部门时为 `[]`）；
   * - 缺省（`undefined`）时在面向具体目标用户的 `DEPT_AND_CHILDREN` 授权/防越级守卫中按 fail-closed 视为空集。
   */
  readonly subtreeDepartmentIds?: readonly string[]
  readonly roles: ReadonlyArray<{
    /** 角色不可变主键（UUIDv7），Cedar 实体 uid 唯一允许使用的标识符 */
    readonly id: string
    readonly code: string
    readonly permissions: readonly Permission[]
  }>
}

export interface RequestContext {
  readonly traceId: string
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly authMode: 'cookie' | 'bearer' | 'public'
  readonly sessionId: string | null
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
