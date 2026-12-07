import { middlewareGen } from '@orpc/effect'
import { Context, Option, type Layer } from 'effect'

import { requireAuthenticatedUser } from '#shared/data-scope'
import type { CoreRouterServices, ModuleRegistry } from '#shared/module-manifest'
import type { OrpcHandlerContext } from '#shared/orpc'
import { CurrentActor } from '#shared/request-context'

import type { buildModuleLayers } from '../composition/modules.gen.ts'

export type AppRouterServices =
  | CoreRouterServices
  | ModuleRegistry
  | Layer.Success<ReturnType<typeof buildModuleLayers>>

export type AppRouterContext = OrpcHandlerContext<AppRouterServices>

/** 认证中间件注入 `CurrentActor` 后的下游上下文：`R` 通道显式包含 `CurrentActor`。 */
type AuthenticatedRouterContext = OrpcHandlerContext<AppRouterServices | CurrentActor>

/**
 * 已认证路由的统一中间件：确保请求已登录且账号未禁用，并把 `CurrentActor` 注入下游 `effect/context`。
 *
 * - 若外层 `createAccessMetaInterceptor()` 已注入 `CurrentActor` 则直接复用原 `effect/context` 引用，
 *   命中 `@orpc/effect` `layerChangedServices` 快路径避免重复 `Context.add` 与 Map 浅拷贝；
 * - 未认证抛 `401 UNAUTHORIZED`、账号禁用抛 `403 ACCOUNT_DISABLED`，由 `effect/wrap` 统一翻译为 `ORPCError`；
 * - 通过 `next({ context })` 改写下游上下文，`middlewareGen` 会把新增服务叠加到 Fiber 上下文。
 */
export const requireAuthMiddleware = middlewareGen<
  AppRouterContext,
  AuthenticatedRouterContext,
  unknown,
  unknown
>(function* (options) {
  const existing = Context.getOption(options.context['effect/context'], CurrentActor)
  if (Option.isSome(existing)) {
    // 前置 `Option.isSome(existing)` 已证明 `CurrentActor` 位于 `effect/context`，保持同引用透传
    return yield* options.next({
      context: options.context as AuthenticatedRouterContext,
    })
  }

  const actor = yield* requireAuthenticatedUser
  const nextContext: AuthenticatedRouterContext = {
    ...options.context,
    'effect/context': Context.add(options.context['effect/context'], CurrentActor, actor),
  }
  return yield* options.next({ context: nextContext })
})
