import { createConnection } from 'node:net'
import process from 'node:process'

import { SpanStatusCode } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'

import { ERROR_CATALOG, INFRA_ERROR_CATALOG } from '@verluma/contract/errors'
import { consoleProtocol, encodeEvent, eventWriter } from '@verluma/runtime/dev-channel'
import { devSeverity, type WideEventPayload } from '@verluma/runtime/wide-event'

let channel: { session: string; write: ReturnType<typeof eventWriter> } | undefined
let tracing = false
const errors = new Map(Object.entries({ ...ERROR_CATALOG, ...INFRA_ERROR_CATALOG }))
const taskOrigins = new Map<string, { requestId: string; expires: number }>()

/** 只在当前 API 会话记住数据库实际返回的投递 ID，重试可复用，跨进程时不猜来源。 */
export function linkDevTasks(requestId: string | undefined, intents: readonly { id: string }[]) {
  if (!channel || !requestId) {
    return
  }
  const expires = performance.now() + 600_000
  for (const { id } of intents.slice(-500)) {
    taskOrigins.set(id, { requestId, expires })
    if (taskOrigins.size > 500) {
      taskOrigins.delete(taskOrigins.keys().next().value!)
    }
  }
}

/** 仅由开发启动入口开启。连接失败、超时或关闭后继续使用原来宽事件输出。 */
export function connectDevEvents() {
  const {
    VERLUMA_DEV_SOCKET: path,
    VERLUMA_DEV_SESSION: session,
    VERLUMA_DEV_TICKET: ticket,
  } = process.env
  if (
    process.env.NODE_ENV !== 'development' ||
    !path ||
    !session ||
    !ticket ||
    !/^[a-f0-9]{64}$/.test(ticket)
  ) {
    return
  }
  delete process.env.VERLUMA_DEV_TICKET
  const socket = createConnection({ path })
  socket.unref()
  const client = { session, write: eventWriter(socket, session) }
  tracing = process.env.VERLUMA_DEV_SPANS !== '0'
  const deadline = setTimeout(() => socket.destroy(), 2000).unref()
  socket.on('error', () => socket.destroy())
  socket.once('close', () => {
    clearTimeout(deadline)
    if (channel === client) {
      channel = undefined
      taskOrigins.clear()
    }
    tracing = false
  })
  socket.once('connect', () => socket.write(`${consoleProtocol} ${ticket.slice(0, 32)}\n`))
  let ack = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    ack += chunk
    if (!ticket.slice(32).startsWith(ack)) {
      socket.destroy()
    } else if (ack.length === 32) {
      clearTimeout(deadline)
      channel = client
    }
  })
  return () => socket.destroy()
}

export function devTracing() {
  return tracing
}

export function devDetails() {
  return channel !== undefined && process.env.VERLUMA_DEV_DETAILS !== '0'
}

export function sendDevEvent(type: string, data: Record<string, unknown>): void {
  if (!channel) {
    return
  }
  channel.write(type, encodeEvent(channel.session, 'api', type, data))
}

const tags = new Set([
  'AppError',
  'CapacityUnavailable',
  'TypeError',
  'RangeError',
  'AbortError',
  'SqlError',
  'TaskInterrupted',
  'ORPCError',
  'HatchetWorkerLoopError',
  'HatchetWorkerUnexpectedExit',
  'HttpFrameworkError',
  'UnknownDefect',
  'OrpcBoundaryError',
  'TypstError',
  'PrintingError',
])

/** 仅投影已知元数据。原始 URL、fields、异常原文及修复建议都不会透传。 */
export function emitDevSummary(event: WideEventPayload) {
  if (!channel) {
    return false
  }
  const {
    kind,
    requestId,
    traceId,
    otelTraceId,
    otelSpanId,
    sampled,
    method,
    route,
    statusCode,
    durationMs,
    dbQueries,
    txDurationMs,
    warnings,
    errorTag,
    errorCode: recordedCode,
    jobName,
    fields,
  } = event
  const errorCode = errorTag === 'CapacityUnavailable' ? 'SERVICE_UNAVAILABLE' : recordedCode
  const error = errorCode ? errors.get(errorCode) : undefined
  const outboxId = fields['outboxEventId']
  const origin =
    kind === 'job' && typeof outboxId === 'string' ? taskOrigins.get(outboxId) : undefined
  sendDevEvent('summary', {
    level: devSeverity(event),
    originRequestId: origin && origin.expires > performance.now() ? origin.requestId : undefined,
    kind,
    requestId,
    traceId,
    otelTraceId,
    otelSpanId,
    sampled,
    method,
    path: kind === 'http' ? (route ?? '未匹配路由') : undefined,
    statusCode,
    durationMs,
    dbQueries,
    txDurationMs,
    warnings,
    errorTag: errorTag && !tags.has(errorTag) ? 'Error' : errorTag,
    errorCode: error ? errorCode : undefined,
    // 只读已发布的静态契约文案，绝不插入异常参数。
    errorMessage: error?.message.replace(/\{\{\w+\}\}/g, '…'),
    jobName,
    runId:
      kind === 'job' &&
      typeof fields['runId'] === 'string' &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(fields['runId'])
        ? fields['runId']
        : undefined,
    attempt:
      kind === 'job' && Number.isSafeInteger(fields['attempt']) ? fields['attempt'] : undefined,
    aborted: fields['clientAborted'] === true,
    timeout: fields['connectionTimedOut'] === true,
  })
  return true
}

function millis([seconds, nanos]: [number, number]) {
  return seconds * 1000 + nanos / 1_000_000
}

/** 处理器已投影名称与异常栈。禁止传输 attributes、事件正文或状态描述。 */
export function emitDevSpan(span: ReadableSpan) {
  if (!channel || !tracing) {
    return
  }
  const ctx = span.spanContext()
  const location = span.events.find((event) => event.name === 'exception')?.attributes?.[
    'exception.stacktrace'
  ]
  sendDevEvent('span', {
    otelTraceId: ctx.traceId,
    otelSpanId: ctx.spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    name: span.name,
    startMs: millis(span.startTime),
    durationMs: millis(span.duration),
    error: span.status.code === SpanStatusCode.ERROR,
    location: typeof location === 'string' ? location.trim() : undefined,
  })
}
