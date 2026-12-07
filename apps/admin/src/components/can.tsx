import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { type ReactNode } from 'react'

import { isPermission, type Permission } from '@verluma/contract/permissions'

export interface AuthzSubject {
  readonly isSuperAdmin?: boolean
  /** 权限动作键列表：由后端 Cedar 在 `auth.me` 统一求值产出，作为前端功能权限唯一真理源。 */
  readonly permissions: readonly Permission[]
}

interface UseCanInput {
  readonly permission?: Permission | readonly Permission[]
  /** 多权限匹配模式：`any`（满足任一，默认）或 `all`（全部满足） */
  readonly mode?: 'any' | 'all'
  /** 行级或业务守卫：返回 `true` 放行，返回 `false` 或中文提示语拒绝 */
  readonly guard?: () => boolean | string
}

export interface CanResult {
  readonly allowed: boolean
  readonly reason?: string
}

/**
 * 纯函数权限判定（供路由 `beforeLoad`、侧边栏投影与组件共同复用）。
 * 严格信任后端 `auth.me` 经 Cedar 求值返回的 `permissions` 列表，不对 `isSuperAdmin` 额外开前端旁路，
 * 确保后端全局 `forbid` 底线策略能无漂移同步到前端展示。
 */
export function evaluateUserPermission(
  user: AuthzSubject | null,
  permission?: Permission | readonly Permission[],
  mode: 'any' | 'all' = 'any',
): boolean {
  if (!user) {
    return false
  }
  if (!permission) {
    return true
  }
  const required = Array.isArray(permission) ? permission : [permission]
  if (required.length === 0) {
    return true
  }
  return mode === 'all'
    ? required.every((perm) => user.permissions.includes(perm))
    : required.some((perm) => user.permissions.includes(perm))
}

export function canUseOptionalAction(user: AuthzSubject | null, action: string) {
  return isPermission(action) && evaluateUserPermission(user, action)
}

/**
 * 强类型权限 Hook（ADR 0004）：
 * 入参权限点严格限定为 `@verluma/contract/permissions` 导出的 `Permission` 联合类型，
 * 支持单/多权限组合与行级 `guard` 提示语。
 */
function useCan({ permission, mode = 'any', guard }: UseCanInput): CanResult {
  const user = useAuthStore((state) => state.auth.user)
  const hasPerm = evaluateUserPermission(user, permission, mode)
  if (!hasPerm) {
    return { allowed: false, reason: m.auth_missing_permission() }
  }
  if (guard) {
    const guardResult = guard()
    if (guardResult === false) {
      return { allowed: false, reason: m.auth_record_state_denied() }
    }
    if (typeof guardResult === 'string') {
      return { allowed: false, reason: guardResult }
    }
  }
  return { allowed: true }
}

interface CanProps extends UseCanInput {
  /** `hide`（默认）：无权时隐藏；`disable`：保留占位并附 Tooltip 展示中文原因 */
  readonly behavior?: 'hide' | 'disable'
  readonly fallback?: ReactNode
  /** 渲染函数接收权限结果，由调用方决定每个操作的可见与禁用状态。 */
  readonly children: ReactNode | ((result: CanResult) => ReactNode)
}

/**
 * 强类型权限控制组件（ADR 0004）：
 * - 默认 `behavior="hide"` 无权即不渲染；
 * - `behavior="disable"` 渲染禁用包裹态并在悬停时提示具体中文原因。
 */
export function Can({
  permission,
  mode = 'any',
  guard,
  behavior = 'hide',
  fallback = null,
  children,
}: CanProps) {
  const { allowed, reason } = useCan({ permission, mode, guard })
  if (typeof children === 'function') {
    return <>{children({ allowed, reason })}</>
  }
  if (allowed) {
    return <>{children}</>
  }
  if (behavior === 'disable') {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex cursor-not-allowed opacity-50" />}>
          <span className="pointer-events-none inline-flex">{children}</span>
        </TooltipTrigger>
        <TooltipContent>{reason ?? m.auth_action_denied()}</TooltipContent>
      </Tooltip>
    )
  }
  return <>{fallback}</>
}
