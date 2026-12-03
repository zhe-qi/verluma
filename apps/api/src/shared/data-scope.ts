import { Effect } from 'effect'

import { AuthzService } from '#infra/authz.layer'
import { GLOBAL_RESOURCE, type AuthzPrincipalSlice, type Permission } from '@verluma/authz'

import { appError, type AppError } from './errors.ts'
import { CurrentRequestContext, type AuthenticatedUser } from './request-context.ts'
import {
  createRowAccessCheck,
  prepareGrantActor,
  evaluateGrantAuthority,
  evaluateTargetUserAuthority,
  type GrantTarget,
  type TargetUserAuthority,
} from './scope-plan.ts'

export type { AuthenticatedUser } from './request-context.ts'

/**
 * 强校验当前请求已登录且账号未被禁用；否则直接返回 `401 UNAUTHORIZED` 或 `403 ACCOUNT_DISABLED`。
 */
export const requireAuthenticatedUser: Effect.Effect<AuthenticatedUser, AppError> = Effect.gen(
  function* () {
    const reqCtx = yield* CurrentRequestContext
    const user = reqCtx?.user
    if (!user) {
      return yield* appError('UNAUTHORIZED')
    }
    if (user.isDisabled) {
      return yield* appError('ACCOUNT_DISABLED')
    }
    return user
  },
)

/**
 * 执行**功能权限点**校验（Cedar `permit_action_global`，命中策略自动写入 WideEvent `cedarPolicy`）。
 *
 * 使用边界与可拓展定位：
 * - 常规 oRPC / OpenAPI 路由已由 `createAccessMetaInterceptor()` 依据 `@verluma/contract` 的 `accessMeta`
 *   统一强制校验，切片 `service.ts` 通过 `yield* CurrentActor` 取已认证主体即可，无需重复校验；
 * - 保留本函数作为可拓展能力，供以下场景显式调用：
 *   1. 非 oRPC 入口（自定义 Fastify 路由 / WebSocket / CLI / 内部特权边界）需要主动校验动作权限；
 *   2. 单个接口内按业务分支动态要求额外权限点；
 *   3. 强合规场景下需要开启 service 级纵深防御。
 * - 单一职责边界：本函数只回答“该主体是否被授予该动作”，行级可见性统一由 `resolveDataScope()` 与 `assertDataScopeAccess()` 承担。
 */
/**
 * 将已认证主体裁剪为进入 Cedar WASM 求值器的最小切片：
 * 行级部门可见性统一由 `resolveDataScope()` / `assertDataScopeAccess()` 承担，
 * 避免每次动作鉴权把可见部门列表跨 JS↔WASM 边界序列化。
 */
export function toAuthzPrincipalSlice(user: AuthenticatedUser): AuthzPrincipalSlice {
  return {
    id: user.id,
    isSuperAdmin: user.isSuperAdmin,
    isDisabled: user.isDisabled,
    departmentId: user.departmentId,
    dataScope: user.dataScope,
    roles: user.roles,
  }
}

export function authorizeAction(
  action: Permission,
): Effect.Effect<AuthenticatedUser, AppError, AuthzService> {
  return Effect.gen(function* () {
    const user = yield* requireAuthenticatedUser
    const authz = yield* AuthzService

    yield* authz.authorize({
      principal: toAuthzPrincipalSlice(user),
      action,
      resource: GLOBAL_RESOURCE,
    })

    return user
  })
}

/** 索引仅绑定当前加载的只读主体快照，下一次加载主体时重新计算。 */
const rowChecks = new WeakMap<AuthenticatedUser, ReturnType<typeof createRowAccessCheck>>()
const grantActors = new WeakMap<AuthenticatedUser, ReturnType<typeof prepareGrantActor>>()

function grantActorFor(actor: AuthenticatedUser) {
  const existing = grantActors.get(actor)
  if (existing) {
    return existing
  }
  const prepared = prepareGrantActor(actor)
  grantActors.set(actor, prepared)
  return prepared
}

/**
 * 单条资源行级数据权限校验（用于 `getById` / `update` / `remove` / `presignDownload` 防越权访问）。
 * 判定逻辑委托给纯函数 `createRowAccessCheck()`，与列表侧 `resolveDataScope()` 共享同一套数据范围语义：
 * 本函数只负责把“无权限”映射为 `403 DATA_SCOPE_DENIED`。
 */
export function assertDataScopeAccess(
  user: AuthenticatedUser,
  target: {
    readonly resourceLabel: string
    readonly departmentId?: string | null
    readonly ownerId?: string | null
  },
): Effect.Effect<void, AppError> {
  let check = rowChecks.get(user)
  if (!check) {
    check = createRowAccessCheck(user)
    rowChecks.set(user, check)
  }
  if (check(target)) {
    return Effect.void
  }

  return appError('DATA_SCOPE_DENIED', { resource: target.resourceLabel })
}

/**
 * 授权防提权守卫：非超管授予/编辑角色时，目标权限点与数据范围均不得超出操作者自身范围。
 */
export function assertCanGrantRole(
  actor: AuthenticatedUser,
  target: GrantTarget,
  action: Permission,
): Effect.Effect<void, AppError> {
  const result = evaluateGrantAuthority(grantActorFor(actor), target)
  if (result.allowed) {
    return Effect.void
  }
  return appError('FORBIDDEN', { action }, { why: result.reason })
}

/**
 * 双向防越级修改守卫：非超管编辑/启停用户、调整角色或踢出会话时，
 * 目标用户既不能是超管，其现有角色数据范围、可见部门子树与权限点也均不得超出操作者自身范围。
 */
export function assertCanManageTargetUser(
  actor: AuthenticatedUser,
  target: TargetUserAuthority,
  action: Permission,
): Effect.Effect<void, AppError> {
  const result = evaluateTargetUserAuthority(grantActorFor(actor), target)
  if (result.allowed) {
    return Effect.void
  }
  return appError('FORBIDDEN', { action }, { why: result.reason })
}
