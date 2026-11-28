import { type FastifyInstance, type FastifyRequest } from 'fastify'

import { ERROR_CATALOG, formatErrorMessage, type ErrorCode } from '@verluma/contract/errors'
import { type WideEventCollector } from '@verluma/runtime'

import { sendHttpError } from './utils.ts'

/**
 * 框架层非业务异常按 HTTP 状态码选择通用错误码，必要时覆盖默认文案。
 * 同一个状态码只取最泛化的业务码，例如 `403` 一律回 `FORBIDDEN` 而非 `DATA_SCOPE_DENIED`。
 */
const HTTP_ERROR_FALLBACKS: Readonly<
  Partial<Record<number, { readonly code: ErrorCode; readonly message?: string }>>
> = {
  400: { code: 'BAD_REQUEST' },
  401: { code: 'UNAUTHORIZED' },
  403: { code: 'FORBIDDEN' },
  404: { code: 'NOT_FOUND' },
  405: { code: 'BAD_REQUEST', message: '当前接口不支持该 HTTP 请求方法' },
  409: { code: 'CONFLICT' },
  413: { code: 'BAD_REQUEST', message: '请求体超过允许的大小上限' },
  415: { code: 'BAD_REQUEST', message: '不支持的请求媒体类型（Content-Type）' },
  422: { code: 'UNPROCESSABLE_ENTITY' },
  429: { code: 'RATE_LIMITED' },
  500: { code: 'INTERNAL_SERVER_ERROR' },
}

/** 兜底渲染时补全模板占位符所需的通用参数 */
const GENERIC_PARAMS: Partial<Record<ErrorCode, Record<string, string | number>>> = {
  NOT_FOUND: { resource: '接口' },
  FORBIDDEN: { action: '当前操作' },
  CONFLICT: { resource: '资源' },
  RATE_LIMITED: { retryAfterSeconds: 60 },
}

function renderFallback(code: ErrorCode, retryAfterSeconds?: number): string {
  if (code === 'RATE_LIMITED' && retryAfterSeconds !== undefined) {
    return formatErrorMessage('RATE_LIMITED', { retryAfterSeconds })
  }
  const params = GENERIC_PARAMS[code]
  return params ? formatErrorMessage(code, params as never) : ERROR_CATALOG[code].message
}

function resolveStatus(error: unknown): number {
  const status = (error as { readonly statusCode?: unknown }).statusCode
  return typeof status === 'number' && status >= 400 && status <= 599 ? status : 500
}

function resolveRetryAfterSeconds(error: unknown, headerValue: unknown): number | undefined {
  const ttlMs = (error as { readonly ttl?: unknown }).ttl
  if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) {
    return Math.max(1, Math.ceil(ttlMs / 1_000))
  }
  if (typeof headerValue === 'string' || typeof headerValue === 'number') {
    const parsed = Number(headerValue)
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed)
    }
  }
  return undefined
}

export interface RegisterErrorHandlersOptions {
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 全局兜底错误处理（Fastify 官方约定的 `setErrorHandler` / `setNotFoundHandler`）：
 * - 未命中任何作用域路由时返回统一的 `ERROR_CATALOG` 信封，而不是 Fastify 默认结构；
 * - 框架层抛出（如 413 超大请求体、429 限流、插件内部异常）统一收敛并写入 WideEvent，5xx 绝不泄漏内部堆栈；
 * - oRPC 作用域自身已通过 `errorStatusMap` + `errorResponseBodyEncoder` 输出错误，不会走到这里。
 */
export function registerErrorHandlers(
  app: FastifyInstance,
  options?: RegisterErrorHandlersOptions,
): void {
  app.setNotFoundHandler(async (_request, reply) =>
    sendHttpError(reply, {
      status: 404,
      code: 'NOT_FOUND',
      message: renderFallback('NOT_FOUND'),
    }),
  )

  app.setErrorHandler(async (error, request, reply) => {
    // 响应已开始写出（如 SSE hijack 后的异常）时不能再改写状态码与响应体
    if (reply.raw.headersSent || reply.sent) {
      return
    }

    const status = resolveStatus(error)
    const fallback = HTTP_ERROR_FALLBACKS[status]
    const code = fallback?.code ?? 'INTERNAL_SERVER_ERROR'
    const retryAfterSeconds =
      status === 429 ? resolveRetryAfterSeconds(error, reply.getHeader('retry-after')) : undefined

    const wideEvent = options?.getWideEvent?.(request)
    wideEvent?.recordError({
      errorTag: error instanceof Error ? error.name : 'HttpFrameworkError',
      errorCode: code,
      why: error instanceof Error ? error.message : String(error),
    })

    if (status >= 500) {
      request.log.error({ err: error }, '未捕获的请求处理异常')
    }

    return sendHttpError(reply, {
      status,
      code,
      message: fallback?.message ?? renderFallback(code, retryAfterSeconds),
    })
  })
}
