import { SeverityNumber, type Attributes } from '@opentelemetry/api'
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs'
import type { ReadableSpan, TimedEvent } from '@opentelemetry/sdk-trace'

import { ERROR_CATALOG } from '@verluma/contract/errors'

const errorTypes = new Set([
  ...Object.keys(ERROR_CATALOG),
  'AppError',
  'SqlError',
  'TypeError',
  'RangeError',
  '22P02',
  '22003',
  '23503',
  '23505',
  '23514',
  '40001',
  '40P01',
])

function isErrorField(key: string) {
  return key === 'effect.cause' || key.startsWith('exception.') || key.startsWith('error.')
}

function isRestrictedAttribute(key: string) {
  return (
    isErrorField(key) ||
    key === 'db.query.text' ||
    key === 'db.statement' ||
    key.startsWith('db.query.parameter.')
  )
}

function withoutRestrictedFields(attributes: Attributes) {
  if (!Object.keys(attributes).some(isRestrictedAttribute)) {
    return attributes
  }
  return Object.fromEntries(
    Object.entries(attributes).filter(([key]) => !isRestrictedAttribute(key)),
  )
}

// 不保留异常文本、绝对路径或任意函数名。仅从已知文件重建有限的源码位置。
function exceptionAttributes(attributes: Attributes): Attributes {
  const type = attributes['exception.type']
  const stack = attributes['exception.stacktrace']
  const result: Attributes = {
    'exception.type': typeof type === 'string' && errorTypes.has(type) ? type : 'Error',
  }
  if (typeof stack === 'string') {
    const frames = []
    for (const line of stack.slice(0, 16_384).split('\n')) {
      if (!line.trimStart().startsWith('at ')) {
        continue
      }
      const match =
        /\/apps\/api\/src\/((?:infra\/(?:db\.layer|pglite-effect-adapter)|shared\/errors)\.ts:\d{1,6}:\d{1,5})\)?$/.exec(
          line,
        )
      if (match) {
        frames.push(`    at ${match[1]}`)
      }
      if (frames.length === 5) {
        break
      }
    }
    if (frames.length) {
      result['exception.stacktrace'] = frames.join('\n')
    }
  }
  return result
}

function projectEvent(event: TimedEvent): TimedEvent {
  const attrs = event.attributes ?? {}
  if (event.name === 'exception') {
    return { ...event, attributes: exceptionAttributes(attrs) }
  }
  // Effect 同时把日志正文写进事件名，把 Cause.pretty 写进 effect.cause。
  const level = attrs['effect.logLevel']
  const highSeverity = level === 'WARN' || level === 'ERROR' || level === 'FATAL'
  const hasError = Object.keys(attrs).some(isErrorField)
  if (!highSeverity && !hasError) {
    return event.attributes
      ? { ...event, attributes: withoutRestrictedFields(event.attributes) }
      : event
  }
  return {
    ...event,
    name: 'effect.log',
    attributes: {
      ...(hasError ? exceptionAttributes(attrs) : {}),
      ...(highSeverity ? { 'effect.logLevel': level } : {}),
    },
  }
}

/** SDK 的 spanContext 和计数器由原型提供，显式投影以保留追踪关系并排除 SDK 私有字段。 */
export function projectSpan(span: ReadableSpan): ReadableSpan {
  const ctx = span.spanContext()
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => ctx,
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: { code: span.status.code },
    attributes: withoutRestrictedFields(span.attributes),
    links: span.links.map((link) =>
      link.attributes ? { ...link, attributes: withoutRestrictedFields(link.attributes) } : link,
    ),
    events: span.events.map(projectEvent),
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  }
}

/** 警告及以上可能已内插 Cause.pretty，无法从最终正文可靠分离参数。 */
export function projectLog(record: ReadableLogRecord): ReadableLogRecord {
  const hasError = Object.keys(record.attributes).some(isRestrictedAttribute)
  if (!hasError && (record.severityNumber ?? 0) < SeverityNumber.WARN) {
    return record
  }
  return {
    hrTime: record.hrTime,
    hrTimeObserved: record.hrTimeObserved,
    spanContext: record.spanContext,
    resource: record.resource,
    instrumentationScope: record.instrumentationScope,
    severityNumber: record.severityNumber,
    severityText: record.severityText,
    body: '日志详情已隐藏',
    attributes: hasError ? exceptionAttributes(record.attributes) : {},
    droppedAttributesCount: record.droppedAttributesCount,
  }
}
