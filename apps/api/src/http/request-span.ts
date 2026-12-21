import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  isSpanContextValid,
  trace,
  type Span,
  type HrTime,
} from '@opentelemetry/api'
import { Clock, Context, Option } from 'effect'
import type { FastifyRequest } from 'fastify'

import type { WideEventPayload } from '@verluma/runtime'

// 只接受明确开启且由 Fastify 核验过的直连代理。代理必须覆盖外部 traceparent。
// 不继承客户端的 baggage、tracestate 或全局活动上下文。
function parentContext(request: FastifyRequest, trusted: boolean) {
  const value = request.headers.traceparent
  if (!trusted || typeof value !== 'string' || (request.ips?.length ?? 0) < 2) {
    return ROOT_CONTEXT
  }
  const match = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(value.trim())
  if (!match) {
    return ROOT_CONTEXT
  }
  const parent = {
    traceId: match[1]!,
    spanId: match[2]!,
    traceFlags: Number.parseInt(match[3]!, 16) & 1,
    isRemote: true,
  }
  return isSpanContextValid(parent) ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT
}

// 与 Effect 的子 Span 共用同一个高精度时钟，避免倒退的子毫秒区间。
function spanTime(clock: Clock.Clock): HrTime {
  const nanos = clock.currentTimeNanosUnsafe()
  return [Number(nanos / 1_000_000_000n), Number(nanos % 1_000_000_000n)]
}

export function startRequestSpan(
  context: Context.Context<never>,
  request: FastifyRequest,
  requestId: string,
  trusted: boolean,
) {
  // 直接使用当前 Runtime 的 Tracer。空层、并行测试和热重载都不能借用另一个 Runtime 的全局实例。
  const tracer = Context.getOption(context, OtelTracer.OtelTracer)
  if (Option.isNone(tracer)) {
    return undefined
  }
  const route = request.routeOptions.url
  const method = request.method
  const span = tracer.value.startSpan(
    route ? `${method} ${route}` : method,
    {
      kind: SpanKind.SERVER,
      startTime: spanTime(Context.get(context, Clock.Clock)),
      attributes: {
        'http.request.method': method,
        'http.route': route,
        'verluma.request_id': requestId,
      },
    },
    parentContext(request, trusted),
  )
  const ids = span.spanContext()
  return {
    span,
    parentSpan: isSpanContextValid(ids) ? OtelTracer.makeExternalSpan(ids) : undefined,
  }
}

export function endRequestSpan(span: Span, event: WideEventPayload, clock: Clock.Clock) {
  if (event.route && event.method) {
    span.updateName(`${event.method} ${event.route}`)
    span.setAttribute('http.route', event.route)
  }
  if (event.statusCode !== undefined) {
    span.setAttribute('http.response.status_code', event.statusCode)
  }
  const error = event.fields.connectionTimedOut
    ? 'timeout'
    : event.fields.clientAborted
      ? 'client_aborted'
      : event.statusCode !== undefined && event.statusCode >= 500
        ? String(event.statusCode)
        : undefined
  if (error) {
    span.setStatus({ code: SpanStatusCode.ERROR })
    span.setAttribute('error.type', error)
  }
  span.end(spanTime(clock))
}
