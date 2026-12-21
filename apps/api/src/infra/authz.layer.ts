import { Context, Effect, Layer, Option } from 'effect'

import { appError, type AppError } from '#shared/errors'
import {
  createAuthzEvaluator,
  loadDefaultAuthzBundle,
  type AuthzDecision,
  type AuthzEvaluationInput,
  type AuthzEvaluator,
} from '@verluma/authz'
import { annotateWideEvent, recordWideEventCedarPolicy } from '@verluma/runtime'

import { RedisService } from './redis.layer.ts'

export interface AuthzServiceShape {
  readonly evaluate: (input: AuthzEvaluationInput) => Effect.Effect<AuthzDecision>
  /**
   * 鉴权守卫：执行按需切片 Cedar WASM 求值，命中策略写入 WideEvent `cedarPolicy`，拒绝时返回 403 `FORBIDDEN`。
   */
  readonly authorize: (input: AuthzEvaluationInput) => Effect.Effect<void, AppError>
  /** 同步求值器包装为 Effect；参数与返回类型直接从 `AuthzEvaluator` 派生，避免逐字重抄长签名漂移 */
  readonly evaluateAllowedActions: (
    ...args: Parameters<AuthzEvaluator['evaluateAllowedActions']>
  ) => Effect.Effect<ReturnType<AuthzEvaluator['evaluateAllowedActions']>>
  readonly validateTemplateLinks: (
    ...args: Parameters<AuthzEvaluator['validateTemplateLinks']>
  ) => ReturnType<AuthzEvaluator['validateTemplateLinks']>
  /** 角色或部门树等全局策略变更时调用，通过 Redis `INCR authz:ver` 通知全局策略变更 */
  readonly invalidatePolicyCache: (scope?: string) => Effect.Effect<number, AppError>
  /** 单用户状态/部门/角色分配变更时调用，通过 Redis `INCR authz:uver:{userId}` 通知目标用户权限变更 */
  readonly invalidateUserCache: (userId: string, scope?: string) => Effect.Effect<number, AppError>
}

/**
 * AWS Cedar 鉴权服务：基于 `@verluma/authz` 按需切片求值，由 PG 提供权威主体，Redis 版本仅用于变更通知。
 */
export class AuthzService extends Context.Service<AuthzService, AuthzServiceShape>()(
  '@verluma/api/AuthzService',
) {
  static readonly layer = Layer.effect(
    AuthzService,
    Effect.gen(function* () {
      const bundle = yield* Effect.tryPromise({
        try: () => loadDefaultAuthzBundle(),
        catch: (cause) =>
          cause instanceof Error
            ? cause
            : new Error(`加载 Cedar 静态底线策略失败：${String(cause)}`),
      })
      const evaluator: AuthzEvaluator = createAuthzEvaluator(bundle)
      const maybeRedis = yield* Effect.serviceOption(RedisService)

      const evaluate = Effect.fnUntraced(function* (input: AuthzEvaluationInput) {
        return yield* Effect.sync(() => evaluator.isAuthorized(input))
      })

      const authorize = Effect.fn('authz.authorize')(function* (input: AuthzEvaluationInput) {
        const decision = yield* evaluate(input)
        const policyLabel = decision.reason.length > 0 ? decision.reason.join(',') : 'default_deny'
        yield* recordWideEventCedarPolicy(policyLabel)
        if (decision.errors.length > 0) {
          yield* annotateWideEvent({}, { cedarErrors: decision.errors })
        }

        if (!decision.allowed) {
          return yield* appError(
            'FORBIDDEN',
            { action: input.action },
            {
              why: `Cedar 策略拒绝操作 ${input.action}（命中策略：${policyLabel}）`,
              fix: '请确认当前角色拥有对应权限且目标资源位于允许的数据范围内',
            },
          )
        }
      })

      const evaluateAllowedActions = (
        ...args: Parameters<AuthzEvaluator['evaluateAllowedActions']>
      ) => Effect.sync(() => evaluator.evaluateAllowedActions(...args))

      const invalidatePolicyCache = (scope?: string) =>
        Option.isSome(maybeRedis) ? maybeRedis.value.bumpAuthzVersion(scope) : Effect.succeed(0)

      const invalidateUserCache = (userId: string, scope?: string) =>
        Option.isSome(maybeRedis)
          ? maybeRedis.value.bumpUserAuthzVersion(userId, scope)
          : Effect.succeed(0)

      return AuthzService.of({
        evaluate,
        authorize,
        evaluateAllowedActions,
        validateTemplateLinks: evaluator.validateTemplateLinks,
        invalidatePolicyCache,
        invalidateUserCache,
      })
    }),
  )
}
