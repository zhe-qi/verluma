import { type FastifyReply } from 'fastify'

import { type ErrorCode, type InfraErrorCode } from '@verluma/contract/errors'

/**
 * 规范化 Origin / Referer URL 为小写 `scheme://host[:port]` 形式，供 CSRF 与 SSE 跨域白名单复用。
 */
export function normalizeOrigin(urlOrOrigin: string): string {
  try {
    return new URL(urlOrOrigin).origin.toLowerCase()
  } catch {
    return urlOrOrigin.trim().toLowerCase().replace(/\/$/, '')
  }
}

/** 读取已由 WideEvent `onRequest` 钩子注入的权威 `X-Trace-Id` */
export function getReplyTraceId(reply: FastifyReply): string {
  return String(reply.getHeader('x-trace-id') ?? '')
}

/**
 * HTTP 插件层统一错误信封输出助手：收敛为 `{ code, message, traceId }`，避免各插件零散手拼字段。
 */
export function sendHttpError(
  reply: FastifyReply,
  params: {
    readonly status: number
    readonly code: ErrorCode | InfraErrorCode
    readonly message: string
    readonly traceId?: string
  },
) {
  return reply.code(params.status).send({
    code: params.code,
    message: params.message,
    traceId: params.traceId ?? getReplyTraceId(reply),
  })
}
