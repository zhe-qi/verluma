import { COMMON_ERROR_STATUSES, ORPCError, type AnyORPCError } from '@orpc/client'
import {
  handlerGen as orpcHandlerGen,
  middlewareGen as orpcMiddlewareGen,
  type InferEffectServices,
  type MiddlewareGenOptions,
  type WithEffectContext,
} from '@orpc/effect'
import { getOpenAPIMeta } from '@orpc/openapi'
import {
  ValidationError,
  type Context as OrpcContext,
  type ErrorMap,
  type Middleware,
  type MiddlewareDone,
  type MiddlewareResult,
  type ORPCErrorConstructorMap,
  type ProcedureClientInterceptor,
  type ProcedureHandler,
  type ProcedureHandlerOptions,
} from '@orpc/server'
import { Cause, Context, Effect, Exit, Option } from 'effect'

import { AuthzService } from '#infra/authz.layer'
import { mapPgUniqueViolation } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { isPermission } from '@verluma/authz/actions'
import { getAccessMeta } from '@verluma/contract'
import {
  ALL_ERROR_STATUS_MAP,
  ERROR_CATALOG,
  INFRA_ERROR_CATALOG,
  type ErrorData,
  type ErrorIssue,
  type ErrorResponse,
} from '@verluma/contract/errors'
import { wideEventContext, type WideEventCollector } from '@verluma/runtime'

import { authorizeAction, type AuthenticatedUser } from './data-scope/access.ts'
import {
  CapacityUnavailable,
  appError,
  compactDefined,
  isAppErrorLike,
  type AppError,
} from './errors.ts'
import { CurrentActor, CurrentRequestContext, type RequestContext } from './request-context.ts'
import { guardStepUp } from './step-up.ts'
import { requiresTwoFactor } from './two-factor-policy.ts'

/** 传给 oRPC `RPCHandler` / `OpenAPIHandler` 的完整状态码映射表（8 业务码 + 5 设施码） */
export const ORPC_ERROR_STATUS_MAP: Record<string, number> = {
  ...COMMON_ERROR_STATUSES,
  ...ALL_ERROR_STATUS_MAP,
}

/** 显式标记已由 `recordAndNormalizeOrpcError` 规范化并记录宽事件的 `ORPCError`，避免拦截器重复记账 */
const NORMALIZED_WIDE_EVENT_ERRORS = new WeakSet<ORPCError<string, ErrorData>>()

/** 强制改密期间仍允许访问的认证接口（末级过程名） */
const PASSWORD_CHANGE_ALLOWED_ACTIONS = new Set(['me', 'changePassword'])

/**
 * 判断当前过程是否属于强制改密白名单：既兼容 `['auth','me']`，也兼容带作用域前缀的 `['admin','auth','me']`。
 */
function isPasswordChangeAllowedPath(path: readonly string[]): boolean {
  if (path.length < 2) {
    return false
  }
  const action = path[path.length - 1]
  const resource = path[path.length - 2]
  return resource === 'auth' && action !== undefined && PASSWORD_CHANGE_ALLOWED_ACTIONS.has(action)
}

/** 延迟身份解析结果（会话 ID 与数据库加载的完整主体） */
export interface ResolvedIdentity {
  readonly sessionId: string | null
  readonly user: AuthenticatedUser | null
}

/** 传给 oRPC Handler 的标准上下文，集成 `@orpc/effect` 的 `WithEffectContext` */
export interface OrpcHandlerContext<Services = never> extends WithEffectContext<Services> {
  readonly requestContext: RequestContext
  readonly wideEvent?: WideEventCollector
  /**
   * 延迟身份解析 Effect：仅在 `createAccessMetaInterceptor` 命中 `access.auth === 'authenticated'` 时
   * 与 Cedar RBAC 守卫在同一次 Effect Fiber 内连续求值；`public` / 404 / 413 / 缺凭证头请求全程零开销。
   */
  readonly resolveIdentity?: (fresh?: boolean) => Effect.Effect<ResolvedIdentity, AppError>
}

export type { MiddlewareGenOptions }

/**
 * Verluma 过程处理器可 yield 的 Effect 约束：除契约声明的 `ORPCError` 外，允许直接 yield `AppError`，
 * 由 `createOrpcEffectContextFromBase` 注入的 `'effect/wrap'`（`wrapEffectWithWideEvent`）统一翻译为 `ORPCError`。
 */
export type AppHandlerGenYield<
  TCurrentContext extends OrpcContext,
  // oxlint-disable-next-line typescript/no-explicit-any
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
> = Effect.Effect<
  unknown,
  AppError | CapacityUnavailable | ReturnType<TErrorConstructorMap[keyof TErrorConstructorMap]>,
  InferEffectServices<TCurrentContext>
>

export interface AppHandlerGen<
  TCurrentContext extends OrpcContext,
  TInput,
  TReturn,
  // oxlint-disable-next-line typescript/no-explicit-any
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
  TYield extends AppHandlerGenYield<TCurrentContext, TErrorConstructorMap>,
> {
  (
    opts: ProcedureHandlerOptions<TCurrentContext, TInput, TErrorConstructorMap>,
    input: TInput,
  ): Generator<TYield, TReturn, never>
}

/**
 * 对 `@orpc/effect` `handlerGen` 的项目级薄封装：
 * `@orpc/effect` 2.0.0-beta.55 起收紧了 `HandlerGenYield` 只允许 `ORPCError`，
 * 而 Verluma 通过 `'effect/wrap'` 在执行边界统一将 `AppError` 转为 `ORPCError`。
 */
export function handlerGen<
  TCurrentContext extends OrpcContext,
  TInput = unknown,
  TReturn = unknown,
  // oxlint-disable-next-line typescript/no-explicit-any
  TErrorConstructorMap extends ORPCErrorConstructorMap<any> = ORPCErrorConstructorMap<{}>,
  TYield extends AppHandlerGenYield<TCurrentContext, TErrorConstructorMap> = AppHandlerGenYield<
    TCurrentContext,
    TErrorConstructorMap
  >,
>(
  handler: AppHandlerGen<TCurrentContext, TInput, TReturn, TErrorConstructorMap, TYield>,
): ProcedureHandler<TCurrentContext, TInput, TReturn, TErrorConstructorMap> {
  return orpcHandlerGen(handler as never)
}

/**
 * Verluma 中间件可 yield 的 Effect 约束：允许 yield `AppError` 或 `ORPCError`，
 * 由 `'effect/wrap'` 在执行边界统一翻译并记录宽事件。
 */
export type AppMiddlewareGenYield<TInContext extends OrpcContext> = Effect.Effect<
  unknown,
  AppError | AnyORPCError,
  InferEffectServices<TInContext>
>

export interface AppMiddlewareGen<
  TInContext extends OrpcContext,
  TOutContext extends OrpcContext,
  TInput,
  TOutput,
  // oxlint-disable-next-line typescript/no-explicit-any
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
  TYield extends AppMiddlewareGenYield<TInContext>,
> {
  (
    opts: MiddlewareGenOptions<TInContext, TOutput, TErrorConstructorMap>,
    input: TInput,
    done: MiddlewareDone<TOutput>,
  ): Generator<TYield, MiddlewareResult<TOutContext, TOutput>, never>
}

/**
 * 对 `@orpc/effect` `middlewareGen` 的项目级薄封装，允许中间件直接 yield `AppError`。
 */
export function middlewareGen<
  TInContext extends OrpcContext,
  TOutContext extends OrpcContext = object,
  TInput = unknown,
  // oxlint-disable-next-line typescript/no-explicit-any
  TOutput = any,
  TErrorMap extends ErrorMap = {},
  TYield extends AppMiddlewareGenYield<TInContext> = AppMiddlewareGenYield<TInContext>,
>(
  middleware: AppMiddlewareGen<
    TInContext,
    TOutContext,
    TInput,
    TOutput,
    ORPCErrorConstructorMap<TErrorMap>,
    TYield
  >,
): Middleware<TInContext, TOutContext, TInput, TOutput, TErrorMap> {
  return orpcMiddlewareGen(middleware as never)
}

function mapValidationIssues(error: ValidationError): ErrorIssue[] {
  return error.issues.map((issue) => ({
    path: (issue.path ?? []).map((segment) =>
      segment && typeof segment === 'object' && 'key' in segment
        ? String(segment.key)
        : typeof segment === 'number'
          ? segment
          : String(segment),
    ),
    message: issue.message,
  }))
}

/**
 * 统一解包 `ORPCError` 中的底层 `ValidationError`，并将 oRPC 默认的 `BAD_REQUEST` 归一化为 `VALIDATION_ERROR`。
 */
function resolveOrpcValidation(error: AnyORPCError): {
  readonly code: string
  readonly isClientError: boolean
  readonly isOutputValidation: boolean
  readonly causeIssues: ErrorIssue[] | undefined
} {
  const status = ORPC_ERROR_STATUS_MAP[error.code] ?? 500
  const isClientError = status >= 400 && status < 500
  const isOutputValidation = status >= 500 && error.cause instanceof ValidationError
  const causeIssues =
    isClientError && error.cause instanceof ValidationError
      ? mapValidationIssues(error.cause)
      : undefined
  const code =
    error.code === 'BAD_REQUEST' && causeIssues !== undefined ? 'VALIDATION_ERROR' : error.code
  return { code, isClientError, isOutputValidation, causeIssues }
}

/**
 * 单点错误翻译器：将 Effect `AppError` / `ValidationError` / 未知异常统一收敛为标准 `ORPCError`。
 * - 绝不向客户端泄漏内部堆栈或数据库原始异常；
 * - 冗余携带 `traceId` 方便前端报错弹窗一键复制排查。
 */
function toVerlumaOrpcError(error: unknown, traceId?: string): ORPCError<string, ErrorData> {
  if (error instanceof ORPCError) {
    const existingData =
      typeof error.data === 'object' && error.data !== null
        ? (error.data as Partial<ErrorData>)
        : {}
    const { code, isClientError, isOutputValidation, causeIssues } = resolveOrpcValidation(error)
    const data: ErrorData = compactDefined({
      stepUp: code === 'STEP_UP_REQUIRED' ? existingData.stepUp : undefined,
      params: isOutputValidation ? undefined : existingData.params,
      issues: isClientError ? (causeIssues ?? existingData.issues) : undefined,
      traceId:
        traceId ?? (typeof existingData.traceId === 'string' ? existingData.traceId : undefined),
    })
    return new ORPCError(code, {
      message: isOutputValidation ? ERROR_CATALOG.INTERNAL_SERVER_ERROR.message : error.message,
      data,
      cause: error.cause,
    })
  }

  if (error instanceof CapacityUnavailable) {
    return new ORPCError('SERVICE_UNAVAILABLE', {
      message: INFRA_ERROR_CATALOG.SERVICE_UNAVAILABLE.message,
      data: compactDefined({ traceId }),
    })
  }
  if (isAppErrorLike(error)) {
    return new ORPCError(error.code, {
      message: error.message,
      data: compactDefined({
        stepUp: error.code === 'STEP_UP_REQUIRED' ? error.stepUp : undefined,
        params: error.params !== undefined ? { ...error.params } : undefined,
        issues:
          error.status >= 400 && error.status < 500 && error.issues !== undefined
            ? [...error.issues]
            : undefined,
        traceId,
      }),
      cause: error.cause,
    })
  }

  return new ORPCError('INTERNAL_SERVER_ERROR', {
    message: ERROR_CATALOG.INTERNAL_SERVER_ERROR.message,
    data: compactDefined({ traceId }),
    cause: error,
  })
}

/**
 * `/api/v1/*` OpenAPI REST 错误响应编码器：将 `ORPCError` 扁平化为 `{ code, message, params?, traceId?, issues? }`。
 */
export function encodeOpenApiErrorBody(error: AnyORPCError): ErrorResponse {
  const data =
    typeof error.data === 'object' && error.data !== null
      ? (error.data as Partial<ErrorData>)
      : undefined
  const { code, isClientError, isOutputValidation, causeIssues } = resolveOrpcValidation(error)

  return {
    code,
    message: isOutputValidation ? ERROR_CATALOG.INTERNAL_SERVER_ERROR.message : error.message,
    ...compactDefined({
      stepUp: code === 'STEP_UP_REQUIRED' ? data?.stepUp : undefined,
      params: isOutputValidation ? undefined : data?.params,
      issues: isClientError ? (causeIssues ?? data?.issues) : undefined,
      traceId: data?.traceId,
    }),
  }
}

/**
 * 将任意错误记录到宽事件并翻译为标准 `ORPCError`，同时打上防重复记账标记。
 * 供 `wrapEffectWithWideEvent` 与 `createAccessMetaInterceptor` 同步短路路径复用。
 */
function recordAndNormalizeOrpcError(
  rawError: unknown,
  options: {
    readonly traceId?: string
    readonly wideEvent?: WideEventCollector
  },
): ORPCError<string, ErrorData> {
  const error = mapPgUniqueViolation(rawError) ?? rawError
  // 内层 `effect/wrap` 已规范化的 `ORPCError`（如 `middlewareGen` 外层再次捕获 `handlerGen` 失败）
  // 直接原样透传，避免二次 `recordError` 抹掉真实 `errorTag`/`errorCode`/`why`/`fix`。
  if (error instanceof ORPCError && NORMALIZED_WIDE_EVENT_ERRORS.has(error)) {
    return error
  }
  if (options.wideEvent) {
    if (isAppErrorLike(error)) {
      options.wideEvent.recordError({
        errorTag: error._tag,
        errorCode: error.code,
        why: error.why ?? error.message,
        ...compactDefined({ fix: error.fix }),
      })
    } else if (error instanceof Error) {
      options.wideEvent.recordError({
        errorTag: error.name || 'Error',
        why: error.message,
      })
    } else {
      options.wideEvent.recordError({
        errorTag: 'UnknownDefect',
        why: String(error),
      })
    }
  }
  const normalized = toVerlumaOrpcError(error, options.traceId)
  NORMALIZED_WIDE_EVENT_ERRORS.add(normalized)
  return normalized
}

/**
 * 统一将 Effect 失败记录到宽事件并翻译为 `ORPCError`，同时透传 `AbortSignal` 中断。
 */
function wrapEffectWithWideEvent<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly traceId?: string
    readonly wideEvent?: WideEventCollector
  },
): Effect.Effect<A, ORPCError<string, ErrorData>, R> {
  return effect.pipe(
    Effect.catchCause((cause): Effect.Effect<never, ORPCError<string, ErrorData>> => {
      if (Cause.hasInterruptsOnly(cause)) {
        const interruptor = Cause.interruptors(cause).values().next().value
        return Effect.failCause(Cause.interrupt(interruptor))
      }
      // `Cause.squash` 对 Fail 返回失败值、对 Defect 返回缺陷本体，两条路径都需核查；
      // 若内层已规范化并登记，则直接透传该 `ORPCError`，不再重复记录与二次构造。
      const failure = Cause.squash(cause)
      if (failure instanceof ORPCError && NORMALIZED_WIDE_EVENT_ERRORS.has(failure)) {
        return Effect.fail(failure)
      }
      return Effect.fail(recordAndNormalizeOrpcError(failure, options))
    }),
  ) as Effect.Effect<A, ORPCError<string, ErrorData>, R>
}

/**
 * 基于已解析的基础 `Context` 构造每请求 `OrpcHandlerContext`（避免在同一请求内重复调用 `runtime.context()`）。
 */
export function createOrpcEffectContextFromBase<R>(
  baseContext: Context.Context<R>,
  options: {
    readonly requestContext: RequestContext
    readonly wideEvent?: WideEventCollector
    readonly resolveIdentity?: (fresh?: boolean) => Effect.Effect<ResolvedIdentity, AppError>
  },
): OrpcHandlerContext<R> {
  let effectContext = Context.add(baseContext, CurrentRequestContext, options.requestContext)
  if (options.wideEvent) {
    effectContext = wideEventContext(effectContext, options.wideEvent)
  }

  return {
    requestContext: options.requestContext,
    wideEvent: options.wideEvent,
    ...(options.resolveIdentity !== undefined ? { resolveIdentity: options.resolveIdentity } : {}),
    'effect/context': effectContext,
    'effect/wrap': (effect, { kind }) =>
      wrapEffectWithWideEvent(
        options.wideEvent?.parentSpan ? Effect.withSpan(effect, `rpc.${kind}`) : effect,
        {
          traceId: options.requestContext.traceId,
          wideEvent: options.wideEvent,
        },
      ),
  }
}

/**
 * 契约访问控制拦截器：作为全站功能权限点（RBAC）的统一执行入口，依据 `@verluma/contract` 声明的 `accessMeta`
 * 强制完成登录态、账号禁用态与 Cedar 动作权限校验；缺少元数据一律默认拒绝。
 * - 当 `access.auth === 'authenticated'` 且携带延迟身份解析器时，身份解析与 Cedar 动作授权在同一 Effect Fiber 内连续完成；
 * - 缺凭证头、无效权限点、缺失 `AuthzService` 或 `public` 路由均在进入 Effect 之前零 Fiber 短路；
 * - 切片 `service.ts` 只需专注领域规则、行级数据范围与防提权守卫（特殊分支可按需显式调用 `authorizeAction()`）。
 */
export function createAccessMetaInterceptor<
  Services = never,
  TContext extends OrpcHandlerContext<Services> = OrpcHandlerContext<Services>,
>(
  transport?: 'rpc' | 'openapi',
): ProcedureClientInterceptor<
  TContext,
  // oxlint-disable-next-line typescript/no-explicit-any
  any,
  // oxlint-disable-next-line typescript/no-explicit-any
  any
> {
  return async (options) => {
    const errorCtx = {
      traceId: options.context.requestContext.traceId,
      wideEvent: options.context.wideEvent,
    }
    const access = getAccessMeta(options.procedure as never)
    if (!access) {
      throw recordAndNormalizeOrpcError(
        appError(
          'FORBIDDEN',
          { action: options.path.join('.') || 'unknown' },
          { why: '路由缺少访问控制元数据，按默认拒绝策略拦截' },
        ),
        errorCtx,
      )
    }

    // 只用已匹配的契约路径细化通配路由。原始 URL 中可能含有业务标识或敏感值。
    if (transport === 'rpc') {
      errorCtx.wideEvent?.set({ route: `/api/rpc/${options.path.join('/')}` })
    } else if (transport === 'openapi') {
      const meta = getOpenAPIMeta(options.procedure)
      if (meta?.path) {
        errorCtx.wideEvent?.set({ route: `/api/v1${meta.prefix ?? ''}${meta.path}` })
      }
    }

    let nextContext = options.context
    if (access.auth === 'authenticated') {
      const effectContext = options.context['effect/context']
      let authzService: AuthzService['Service'] | undefined
      if (access.permission !== 'self') {
        const permission: string = access.permission
        if (!isPermission(permission)) {
          throw recordAndNormalizeOrpcError(
            appError(
              'FORBIDDEN',
              { action: permission },
              { why: `未登记的契约权限点：${permission}` },
            ),
            errorCtx,
          )
        }
        const maybeAuthz = Context.getOption(effectContext, AuthzService)
        if (Option.isNone(maybeAuthz)) {
          throw recordAndNormalizeOrpcError(
            appError(
              'FORBIDDEN',
              { action: access.permission },
              { why: '运行时上下文缺少 AuthzService，按默认拒绝策略拦截' },
            ),
            errorCtx,
          )
        }
        authzService = maybeAuthz.value
      }

      const env = Option.getOrUndefined(Context.getOption(effectContext, EnvService))
      const enrollmentBlocked = (user: AuthenticatedUser) =>
        !user.twoFactorEnabled &&
        requiresTwoFactor(user, env) &&
        !isPasswordChangeAllowedPath(options.path)
      const initialRequestContext = options.context.requestContext
      const resolveIdentity = options.context.resolveIdentity

      // 既无预解析主体也无凭证解析器（如缺 Cookie/Bearer 头、或 Bearer 端点仅带 Cookie）：零 Fiber 直接 401
      if (initialRequestContext.user === null && resolveIdentity === undefined) {
        throw recordAndNormalizeOrpcError(appError('UNAUTHORIZED'), errorCtx)
      }

      // 仅需登录态（permission === 'self'）且外部已预注入主体时，无需启动额外 Fiber
      if (!access.stepUp && access.permission === 'self' && initialRequestContext.user !== null) {
        if (initialRequestContext.user.isDisabled) {
          throw recordAndNormalizeOrpcError(appError('ACCOUNT_DISABLED'), errorCtx)
        }
        if (
          initialRequestContext.user.mustChangePassword === true &&
          !isPasswordChangeAllowedPath(options.path)
        ) {
          throw recordAndNormalizeOrpcError(appError('PASSWORD_CHANGE_REQUIRED'), errorCtx)
        }
        if (enrollmentBlocked(initialRequestContext.user)) {
          throw recordAndNormalizeOrpcError(appError('TWO_FACTOR_REQUIRED'), errorCtx)
        }
        nextContext = {
          ...options.context,
          resolveIdentity: undefined,
          'effect/context': Context.add(effectContext, CurrentActor, initialRequestContext.user),
        }
      } else {
        const permission = access.permission
        const guardEffect = Effect.gen(function* () {
          let requestContext = initialRequestContext
          if (requestContext.user === null && resolveIdentity !== undefined) {
            // AI 会话、身份复核与受保护操作都读取最新主体，避免流式回答与历史回放使用不同授权。
            const identity = yield* resolveIdentity(
              access.stepUp !== undefined ||
                options.path.at(-1) === 'verifyStepUp' ||
                options.path.at(-2) === 'ai' ||
                (options.path.at(-2) === 'auth' && options.path.at(-1) === 'me'),
            )
            requestContext = {
              ...requestContext,
              sessionId: identity.sessionId,
              user: identity.user,
            }
          }

          const user = requestContext.user
          if (!user) {
            return yield* appError('UNAUTHORIZED')
          }
          if (user.isDisabled) {
            return yield* appError('ACCOUNT_DISABLED')
          }

          if (user.mustChangePassword === true && !isPasswordChangeAllowedPath(options.path)) {
            return yield* appError('PASSWORD_CHANGE_REQUIRED')
          }

          if (enrollmentBlocked(user)) {
            return yield* appError('TWO_FACTOR_REQUIRED')
          }
          if (permission !== 'self' && authzService !== undefined) {
            yield* authorizeAction(permission).pipe(
              Effect.provideService(CurrentRequestContext, requestContext),
              Effect.provideService(AuthzService, authzService),
            )
          }

          if (access.stepUp) {
            yield* guardStepUp(requestContext, access.stepUp, options.path, options.input)
          }
          return { requestContext, actor: user }
        })

        const wrapped = wrapEffectWithWideEvent(
          errorCtx.wideEvent?.parentSpan
            ? Effect.withSpan(guardEffect, 'access.guard')
            : guardEffect,
          errorCtx,
        )
        const exit = await Effect.runPromiseExitWith(effectContext)(wrapped, {
          signal: options.signal,
        })
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) {
            if (options.signal?.aborted) {
              throw options.signal.reason
            }
            throw new Error('访问控制守卫被中断')
          }
          throw Cause.squash(exit.cause)
        }

        const { requestContext: resolvedRequestContext, actor } = exit.value
        // 守卫已完成身份解析与权限核验：一次性把最新 CurrentRequestContext 与 CurrentActor 注入下游，
        // 认证中间件与业务切片可直接复用，避免重复校验与重复查询。
        let nextEffectContext =
          resolvedRequestContext !== initialRequestContext
            ? Context.add(effectContext, CurrentRequestContext, resolvedRequestContext)
            : effectContext
        nextEffectContext = Context.add(nextEffectContext, CurrentActor, actor)
        nextContext = {
          ...options.context,
          requestContext: resolvedRequestContext,
          resolveIdentity: undefined,
          'effect/context': nextEffectContext,
        }
      }
    }

    try {
      return await options.next({ ...options, context: nextContext })
    } catch (error) {
      if (options.signal?.aborted) {
        throw error
      }
      // 已由 recordAndNormalizeOrpcError 规范化并记录宽事件的 ORPCError 直接透传，避免重复记账
      if (error instanceof ORPCError && NORMALIZED_WIDE_EVENT_ERRORS.has(error)) {
        throw error
      }
      const uniqueViolation = mapPgUniqueViolation(error)
      if (uniqueViolation !== undefined) {
        throw recordAndNormalizeOrpcError(uniqueViolation, errorCtx)
      }
      // 兜底规范化 oRPC 边界自身抛出的校验/协议异常（未进入 Effect 壳），确保稳定携带 traceId 与标准 code
      const normalized = toVerlumaOrpcError(error, options.context.requestContext.traceId)
      options.context.wideEvent?.recordError({
        errorTag: error instanceof Error ? error.name : 'OrpcBoundaryError',
        errorCode: normalized.code,
        why: normalized.message,
      })
      throw normalized
    }
  }
}
