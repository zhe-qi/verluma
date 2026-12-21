import { Data } from 'effect'

import {
  ERROR_CATALOG,
  formatErrorMessage,
  type BusinessHttpStatus,
  type ErrorCode,
  type StepUpChallenge,
  type ErrorIssue,
  type ErrorParamValue,
  type ErrorParamsFor,
} from '@verluma/contract/errors'

export interface AppErrorFields {
  readonly code: ErrorCode
  readonly status: BusinessHttpStatus
  readonly message: string
  readonly params?: Readonly<Record<string, ErrorParamValue>>
  readonly stepUp?: StepUpChallenge
  readonly issues?: readonly ErrorIssue[]
  readonly retryable?: false
  readonly why?: string
  readonly fix?: string
  readonly cause?: unknown
}

/**
 * 统一应用领域错误基类（基于 `ERROR_CATALOG` + Effect `Data.TaggedError`）。
 * Service 层严禁裸 `throw` 或 `try/catch` 吞错，所有可预期业务错误必须返回本错误或通过 `defineAppError` 派生的领域错误。
 */
export class AppError extends Data.TaggedError('AppError')<AppErrorFields> {}

/** 共享设施拒绝准入，独立于业务错误目录。 */
export class CapacityUnavailable extends Data.TaggedError('CapacityUnavailable')<{
  message: string
}> {
  readonly code = 'SERVICE_UNAVAILABLE' as const
}

export interface AppErrorOptions {
  readonly message?: string
  readonly stepUp?: StepUpChallenge
  readonly issues?: readonly ErrorIssue[]
  readonly retryable?: false
  readonly why?: string
  readonly fix?: string
  readonly cause?: unknown
}

type ParamsRequired<TCode extends ErrorCode> =
  (typeof ERROR_CATALOG)[TCode]['params'][number] extends never ? false : true

/**
 * 剔除对象中值为 `undefined` 的可选字段，避免序列化或断言中出现显式 `undefined` 键。
 */
export function compactDefined<T extends Record<string, unknown>>(
  obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value
    }
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

/**
 * 基于 `ERROR_CATALOG` 构造强类型 `AppError`，自动填充对应 HTTP 状态码与简体中文模板文案。
 */
export function appError<TCode extends ErrorCode>(
  code: TCode,
  ...args: ParamsRequired<TCode> extends true
    ? [params: ErrorParamsFor<TCode>, options?: AppErrorOptions]
    : [params?: Record<never, never>, options?: AppErrorOptions]
): AppError {
  const entry = ERROR_CATALOG[code]
  const rawParams = args[0] as Record<string, ErrorParamValue> | undefined
  const options = args[1]
  const params = rawParams && Object.keys(rawParams).length > 0 ? rawParams : undefined

  const message =
    options?.message ??
    (params
      ? (formatErrorMessage as (c: ErrorCode, p?: Record<string, ErrorParamValue>) => string)(
          code,
          params,
        )
      : entry.message)

  return new AppError({
    code,
    status: entry.status,
    message,
    ...compactDefined({
      params,
      stepUp: code === 'STEP_UP_REQUIRED' ? options?.stepUp : undefined,
      issues: options?.issues,
      retryable: options?.retryable,
      why: options?.why,
      fix: options?.fix,
      cause: options?.cause,
    }),
  })
}

export interface TaggedAppErrorShape extends AppErrorFields {
  readonly _tag: string
}

/**
 * 为垂直切片定义具名 `Data.TaggedError` 构造器，绑定 `ERROR_CATALOG` 错误码与状态码，
 * 供 `Effect.catchTag` 精确分支处理及 `shared/orpc.ts` 单点翻译器统一转译。
 */
export function defineAppError<const TTag extends string, const TCode extends ErrorCode>(
  tag: TTag,
  code: TCode,
  defaults?: { readonly why?: string; readonly fix?: string },
) {
  const Base = Data.TaggedError(tag)<AppErrorFields>

  return class DefinedAppError extends Base {
    static create(
      ...args: ParamsRequired<TCode> extends true
        ? [params: ErrorParamsFor<TCode>, options?: AppErrorOptions]
        : [params?: Record<never, never>, options?: AppErrorOptions]
    ): DefinedAppError {
      const base = (
        appError as (c: TCode, p?: Record<string, ErrorParamValue>, o?: AppErrorOptions) => AppError
      )(code, args[0] as Record<string, ErrorParamValue> | undefined, {
        why: defaults?.why,
        fix: defaults?.fix,
        ...args[1],
      })

      return new DefinedAppError({
        code: base.code,
        status: base.status,
        message: base.message,
        ...compactDefined({
          params: base.params,
          stepUp: base.stepUp,
          issues: base.issues,
          why: base.why,
          fix: base.fix,
          cause: base.cause,
        }),
      })
    }
  }
}

export function isAppErrorLike(value: unknown): value is TaggedAppErrorShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_tag' in value &&
    'code' in value &&
    'status' in value &&
    'message' in value &&
    typeof (value as { code: unknown }).code === 'string' &&
    Object.hasOwn(ERROR_CATALOG, (value as { code: string }).code)
  )
}
