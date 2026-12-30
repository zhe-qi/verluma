import process from 'node:process'
import { stripVTControlCharacters, styleText } from 'node:util'

import { Context, Effect, Layer, Predicate, Tracer } from 'effect'
import pino from 'pino'

const SENSITIVE_KEY_PATTERN =
  /(?:passw(?:or)?d|pwd|token|secret|api[-_]?key|private[-_]?key|access[-_]?key|authorization|cookie|otp|verify[-_]?code|sms[-_]?code|jwt|csrf|credential|database[-_]?url)/i

const REDACTED_VALUE = '[REDACTED]'
const TRUNCATED_VALUE = '[Truncated]'
const MAX_NORMALIZED_DEPTH = 12
const MAX_NORMALIZED_NODES = 256
const MAX_NORMALIZED_STRING_BYTES = 2_048
const DEFAULT_NDJSON_FLUSH_DELAY_MS = 25
/** 异步缓冲达到 4KB 自动触发一次异步写盘（必须小于 sonic-boom 默认 maxWrite 16KB） */
const NDJSON_MIN_LENGTH_BYTES = 4_096
/** 缓冲硬上限 4MB：磁盘极端阻塞时自动丢弃超限日志，防止开发态宽事件导致 OOM */
const NDJSON_MAX_BUFFER_BYTES = 4 * 1024 * 1024

function isTemporalObject(
  value: object,
): value is
  | Temporal.Instant
  | Temporal.PlainDate
  | Temporal.PlainDateTime
  | Temporal.ZonedDateTime {
  return (
    typeof Temporal !== 'undefined' &&
    (value instanceof Temporal.Instant ||
      value instanceof Temporal.PlainDate ||
      value instanceof Temporal.PlainDateTime ||
      value instanceof Temporal.ZonedDateTime)
  )
}

function boundString(value: string): string {
  // 每个 UTF-16 码元至少占一个 UTF-8 字节，先限制待编码的数据量。
  const prefix = value.slice(0, MAX_NORMALIZED_STRING_BYTES)
  const bytes = Buffer.from(prefix)
  if (prefix.length === value.length && bytes.length <= MAX_NORMALIZED_STRING_BYTES) {
    return value
  }
  let end = MAX_NORMALIZED_STRING_BYTES - TRUNCATED_VALUE.length
  while ((bytes[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return bytes.toString('utf8', 0, end) + TRUNCATED_VALUE
}

function* ownEntries(value: object): Iterable<[string, unknown]> {
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      yield [key, (value as Record<string, unknown>)[key]]
    }
  }
}

/**
 * 递归安全归一化：将任意输入压平成可安全序列化的纯 JSON 结构。
 * - 动态任意深度的敏感键按正则就地抹除，忽略 `__proto__` 防原型污染，不污染调用方原对象；
 * - `Error`/`Date`/`Temporal`/`URL`/`RegExp` 保留可读语义，`Array`/`Set` 与 `Map`/`Headers`/普通对象统一收口；
 * - 循环引用替换为 `[Circular]`，非循环共享引用（DAG）可正常展开。
 */
function normalizeForRedaction(
  value: unknown,
  budget: { remaining: number; readonly seen: WeakSet<object> },
  depth: number,
): unknown {
  budget.remaining -= 1
  if (typeof value === 'string' || typeof value === 'bigint') {
    return boundString(value.toString())
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (value instanceof URL || value instanceof RegExp || isTemporalObject(value)) {
    return boundString(value.toString())
  }
  if (budget.seen.has(value)) {
    return '[Circular]'
  }
  if (depth >= MAX_NORMALIZED_DEPTH || budget.remaining === 0) {
    return TRUNCATED_VALUE
  }

  budget.seen.add(value)
  try {
    if (Array.isArray(value) || value instanceof Set) {
      const output: unknown[] = []
      for (const item of value) {
        output.push(normalizeForRedaction(item, budget, depth + 1))
        if (budget.remaining === 0) {
          break
        }
      }
      return output
    }
    const entries: Iterable<[unknown, unknown]> =
      value instanceof Map || value instanceof Headers
        ? value.entries()
        : ownEntries(value instanceof Error ? { name: value.name, message: value.message } : value)
    const output: Record<string, unknown> = {}
    for (const [rawKey, entry] of entries) {
      const key = String(rawKey)
      if (key === '__proto__' || SENSITIVE_KEY_PATTERN.test(key)) {
        budget.remaining -= 1
        if (key !== '__proto__') {
          output[boundString(key)] = REDACTED_VALUE
        }
      } else {
        output[boundString(key)] = normalizeForRedaction(entry, budget, depth + 1)
      }
      if (budget.remaining === 0) {
        break
      }
    }
    return output
  } finally {
    budget.seen.delete(value)
  }
}

/**
 * 静态硬凭证脱敏：在日志单一出口抹除密码、令牌、Cookie、密钥与验证码字段，绝不整包泄漏敏感凭证。
 */
export function redactCredentials(value: unknown): unknown {
  return normalizeForRedaction(
    value,
    {
      remaining: MAX_NORMALIZED_NODES,
      seen: new WeakSet<object>(),
    },
    0,
  )
}

export type WideEventKind = 'http' | 'job' | 'system'

/** 宽事件可观测字段的唯一真理源：种子只取创建时已确定的子集，终态载荷在此基础上叠加聚合指标。 */
export interface WideEventPatch {
  readonly method?: string
  readonly path?: string
  readonly route?: string
  readonly statusCode?: number
  readonly userId?: string
  readonly departmentId?: string
  readonly cedarPolicy?: string
  readonly jobName?: string
  readonly stepName?: string
}

/** 宽事件种子：只允许预填创建时即可确定的字段（HTTP 方法/路径、Hatchet 任务/步骤）。 */
export interface WideEventSeed extends Pick<
  WideEventPatch,
  'method' | 'path' | 'route' | 'jobName' | 'stepName'
> {
  readonly kind: WideEventKind
  readonly traceId: string
  readonly requestId?: string
  /** 仅在进程内传递，用于显式设置每次 Effect 执行的父 Span。 */
  readonly parentSpan?: Tracer.ExternalSpan
  /** 起始墙钟毫秒时间戳（未提供单调时钟时回退为耗时基准） */
  readonly startedAtMs: number
  /** 起始单调时钟纳秒数（推荐由 `Clock.monotonicTimeNanosUnsafe()` 提供，免疫 NTP 校时回拨） */
  readonly startedAtMonotonicNanos?: bigint
}

export interface WideEventErrorInfo {
  readonly errorTag: string
  readonly errorCode?: string
  readonly why?: string
  readonly fix?: string
}

export type WideEventWarning = 'suspected N+1' | 'slow transaction'

export interface WideEventPayload extends WideEventPatch {
  readonly requestId?: string
  readonly otelTraceId?: string
  readonly otelSpanId?: string
  readonly sampled?: boolean
  readonly kind: WideEventKind
  readonly timestamp: string
  readonly traceId: string
  readonly durationMs: number
  readonly dbQueries: number
  readonly txDurationMs: number
  readonly warnings: readonly WideEventWarning[]
  readonly errorTag?: string
  readonly errorCode?: string
  readonly why?: string
  readonly fix?: string
  readonly fields: Record<string, unknown>
}

export interface WideEventCollector {
  readonly requestId?: string
  readonly parentSpan?: Tracer.ExternalSpan
  readonly set: (patch: WideEventPatch) => void
  readonly addField: (key: string, value: unknown) => void
  readonly addFields: (fields: Record<string, unknown>) => void
  readonly recordCedarPolicy: (policy: string) => void
  readonly recordDbQuery: () => void
  readonly recordTxDuration: (durationMs: number) => void
  readonly recordError: (info: WideEventErrorInfo) => void
  readonly finalize: (endTimeMs: number, endMonotonicNanos?: bigint) => WideEventPayload
}

export const SUSPECTED_N_PLUS_ONE_THRESHOLD = 10
export const SLOW_TRANSACTION_THRESHOLD_MS = 200

type ObservedState = { -readonly [K in keyof WideEventPatch]?: WideEventPatch[K] }

const PATCH_KEYS = [
  'method',
  'path',
  'route',
  'statusCode',
  'userId',
  'departmentId',
  'cedarPolicy',
  'jobName',
  'stepName',
] as const satisfies ReadonlyArray<keyof WideEventPatch>

const ERROR_INFO_KEYS = ['errorTag', 'errorCode', 'why', 'fix'] as const satisfies ReadonlyArray<
  keyof WideEventErrorInfo
>

/** 将非 `undefined` 字段按白名单就地合并到目标对象，确保 `undefined` 不覆写种子值或既有记录。 */
function assignDefined<T extends object, K extends keyof T>(
  target: T,
  source: Partial<Readonly<T>>,
  keys: ReadonlyArray<K>,
): void {
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined) {
      target[key] = value
    }
  }
}

/**
 * 为单次 HTTP 请求或单个 Hatchet Step 创建独立可变宽事件收集器，结束时一次性输出结构化宽事件。
 */
export function createWideEventCollector(seed: WideEventSeed): WideEventCollector {
  const observed: ObservedState = {}
  assignDefined(observed, seed, PATCH_KEYS)
  let dbQueries = 0
  let txDurationMs = 0
  let errorInfo: WideEventErrorInfo | undefined
  let fields: Record<string, unknown> | undefined

  const putField = (key: string, value: unknown): void => {
    if (key === '__proto__') {
      return
    }
    fields ??= {}
    fields[key] = value
  }

  return {
    requestId: seed.requestId,
    parentSpan: seed.parentSpan,
    set(patch) {
      assignDefined(observed, patch, PATCH_KEYS)
    },
    addField: putField,
    addFields(record) {
      for (const [key, value] of Object.entries(record)) {
        putField(key, value)
      }
    },
    recordCedarPolicy(policy) {
      const labels = new Set(
        [observed.cedarPolicy, policy]
          .filter(Boolean)
          .join(',')
          .split(',')
          .map((label) => label.trim())
          .filter(Boolean),
      )
      if (labels.size > 0) {
        observed.cedarPolicy = [...labels].join(',')
      }
    },
    recordDbQuery() {
      dbQueries += 1
    },
    recordTxDuration(durationMs) {
      if (durationMs > txDurationMs) {
        txDurationMs = Math.round(durationMs)
      }
    },
    recordError(info) {
      errorInfo = info
    },
    finalize(endTimeMs, endMonotonicNanos) {
      const rawDurationMs =
        seed.startedAtMonotonicNanos !== undefined && endMonotonicNanos !== undefined
          ? Number(endMonotonicNanos - seed.startedAtMonotonicNanos) / 1_000_000
          : endTimeMs - seed.startedAtMs
      const durationMs = Math.max(0, Math.round(rawDurationMs))
      const warnings: WideEventWarning[] = []
      if (dbQueries > SUSPECTED_N_PLUS_ONE_THRESHOLD) {
        warnings.push('suspected N+1')
      }
      if (txDurationMs > SLOW_TRANSACTION_THRESHOLD_MS) {
        warnings.push('slow transaction')
      }

      const payload: { -readonly [K in keyof WideEventPayload]: WideEventPayload[K] } = {
        kind: seed.kind,
        timestamp: Temporal.Instant.fromEpochMilliseconds(endTimeMs).toString(),
        traceId: seed.traceId,
        durationMs,
        dbQueries,
        txDurationMs,
        warnings,
        // 未写入任何自定义字段时直接短路，避免空对象仍走归一化遍历
        // fields 由 putField 创建，根节点始终是普通对象，归一化仅改变内部值。
        fields: fields ? (redactCredentials(fields) as Record<string, unknown>) : {},
      }
      if (seed.requestId !== undefined) {
        payload.requestId = seed.requestId
      }
      if (seed.parentSpan) {
        payload.otelTraceId = seed.parentSpan.traceId
        payload.otelSpanId = seed.parentSpan.spanId
        payload.sampled = seed.parentSpan.sampled
      }
      assignDefined(payload, observed, PATCH_KEYS)
      if (errorInfo !== undefined) {
        assignDefined(payload, errorInfo, ERROR_INFO_KEYS)
      }
      return payload
    },
  }
}

/** 基于 Effect v4 `Context.Reference` 的当前 Fiber 宽事件收集器上下文。 */
export const CurrentWideEvent = Context.Reference<WideEventCollector | undefined>(
  '@verluma/runtime/CurrentWideEvent',
  { defaultValue: () => undefined },
)

/** 在框架与 Effect 的执行边界同步传递收集器和父 Span，避免在异步回调中查全局上下文。 */
export function wideEventContext<R>(
  base: Context.Context<R>,
  collector: WideEventCollector | undefined,
): Context.Context<R> {
  const context = Context.add(base, CurrentWideEvent, collector)
  return collector?.parentSpan
    ? Context.add(context, Tracer.ParentSpan, collector.parentSpan)
    : context
}

/** 在指定宽事件收集器作用域内执行 Effect */
export function withWideEvent<A, E, R>(
  collector: WideEventCollector,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const scoped = Effect.provideService(effect, CurrentWideEvent, collector)
  return collector.parentSpan ? Effect.withParentSpan(scoped, collector.parentSpan) : scoped
}

export const annotateWideEvent = Effect.fnUntraced(function* (
  patch: WideEventPatch,
  extraFields?: Record<string, unknown>,
) {
  const collector = yield* CurrentWideEvent
  if (!collector) {
    return
  }
  collector.set(patch)
  if (extraFields) {
    collector.addFields(extraFields)
  }
})

export const recordWideEventCedarPolicy = Effect.fnUntraced(function* (policy: string) {
  ;(yield* CurrentWideEvent)?.recordCedarPolicy(policy)
})

export const recordWideEventDbQuery = Effect.fnUntraced(function* () {
  ;(yield* CurrentWideEvent)?.recordDbQuery()
})

export const recordWideEventTx = Effect.fnUntraced(function* (durationMs: number) {
  ;(yield* CurrentWideEvent)?.recordTxDuration(durationMs)
})

export const recordWideEventError = Effect.fnUntraced(function* (info: WideEventErrorInfo) {
  ;(yield* CurrentWideEvent)?.recordError(info)
})

type AnsiFormat = 'dim' | 'bold' | 'green' | 'yellow' | 'red' | 'cyan'
// 与开发终端 Entry.prepare 的优先级一致，一条事件只归入一个级别。
export function devSeverity(
  event: Omit<WideEventPayload, 'fields'> & Partial<Pick<WideEventPayload, 'fields'>>,
) {
  const status = event.statusCode ?? 0
  const attempt = event.fields?.['attempt']
  if (
    status >= 500 ||
    event.errorTag ||
    event.errorCode ||
    event.fields?.['connectionTimedOut'] === true
  ) {
    return 'error'
  }
  if (
    status >= 400 ||
    event.warnings.length ||
    event.fields?.['clientAborted'] === true ||
    (event.kind === 'job' &&
      ((typeof attempt === 'number' && attempt > 1) ||
        /^attempt-(?:[2-9]|[1-9]\d+)$/.test(event.stepName ?? '')))
  ) {
    return 'warn'
  }
  return 'info'
}

type WideEventSeverity = 'ERROR' | 'WARN' | 'INFO'

function resolveSeverity(event: WideEventPayload): WideEventSeverity {
  if (
    event.errorTag !== undefined ||
    (event.statusCode ?? 200) >= 500 ||
    event.fields['connectionTimedOut'] === true
  ) {
    return 'ERROR'
  }
  return (event.statusCode ?? 200) >= 400 ||
    event.warnings.length > 0 ||
    event.fields['clientAborted'] === true
    ? 'WARN'
    : 'INFO'
}

/**
 * 基于 Node 原生 `util.styleText` 上色；`validateStream: false` 使非 TTY 环境（如单测）
 * 在显式要求彩色时仍能产出 ANSI 转义序列，而 `color === false` 时直接返回原文。
 */
function paint(text: string, format: AnsiFormat, enabled: boolean): string {
  return enabled ? styleText(format, text, { validateStream: false }) : text
}

function readAiLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  // 自定义字段中的换行和控制字符不能改变终端日志的行结构。
  return (
    stripVTControlCharacters(value)
      .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
      .trim() || undefined
  )
}

function readAiCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function formatAiContext(context: Record<PropertyKey, unknown>, devMeta: unknown): string {
  const included = readAiCount(context.included)
  const dropped = readAiCount(context.dropped)
  const total =
    included !== undefined && dropped !== undefined ? readAiCount(included + dropped) : undefined
  const folded = readAiCount(context.foldedTools)
  const hidden = readAiCount(context.hiddenSources)
  const estimated = readAiCount(context.estInput)
  const budget = readAiCount(context.budget)
  const meta = Predicate.isObject(devMeta) ? devMeta : undefined
  const rules = readAiCount(meta?.redactRules)
  const hits = readAiCount(meta?.redactHits)
  const redact =
    rules !== undefined && hits !== undefined ? ` redact=${rules}rules/${hits}hits` : ''

  return `msg=${included ?? '-'}/${total ?? '-'} dropped=${dropped ?? '-'} folded=${folded ?? '-'} hidden=${hidden ?? '-'} est=${estimated ?? '-'}/${budget ?? '-'}${redact}`
}

function appendAiSummary(lines: string[], fields: Record<string, unknown>, color: boolean): void {
  const model = readAiLabel(fields.aiModelId)
  if (model === undefined) {
    return
  }

  const stop = Predicate.isObject(fields.aiStop) ? fields.aiStop : undefined
  const usage = Predicate.isObject(fields.aiUsage) ? fields.aiUsage : undefined
  const steps = Array.isArray(fields.aiSteps) ? fields.aiSteps : []
  const tools = new Set<string>()
  let errorCount = 0
  for (const step of steps) {
    if (!Predicate.isObject(step)) {
      continue
    }
    errorCount += Math.max(readAiCount(step.errs) ?? 0, step.outcome === 'failed' ? 1 : 0)
    if (Array.isArray(step.tools)) {
      for (const tool of step.tools) {
        const label = readAiLabel(tool)
        if (label !== undefined) {
          tools.add(label)
        }
      }
    }
  }

  const finish = readAiLabel(fields.aiFinishReason) ?? 'unknown'
  const stepCount = readAiCount(stop?.steps) ?? '-'
  const maxSteps = readAiCount(stop?.maxSteps)
  const stepLimit = maxSteps === undefined ? '' : `/${maxSteps}`
  const input = readAiCount(usage?.input) ?? '-'
  const cacheRead = readAiCount(usage?.cacheRead) ?? '-'
  const output = readAiCount(usage?.output) ?? '-'
  const aborted = stop?.aborted === true ? ' aborted=true' : ''
  const errors = errorCount > 0 ? ` errs=${errorCount}` : ''
  lines.push(
    `  ${paint('ai:', 'cyan', color)} model=${model} finish=${finish} steps=${stepCount}${stepLimit} tools=[${[...tools].join(',')}] usage=${input}(cache=${cacheRead})/${output}${aborted}${errors}`,
  )

  if (Predicate.isObject(fields.aiContext)) {
    lines.push(
      `  ${paint('ai.ctx:', 'cyan', color)} ${formatAiContext(fields.aiContext, fields.aiDevMeta)}`,
    )
  }
}

/**
 * 渲染本地开发态彩色可读终端宽事件摘要：
 * - `dbQueries > 10` 标黄 `⚠ suspected N+1`
 * - `txDurationMs > 200` 标黄 `⚠ slow transaction`
 * - 报错高亮 `errorTag` + `why` + `fix`
 */
export function formatDevWideEvent(
  event: WideEventPayload,
  options?: { readonly color?: boolean; readonly colorize?: boolean },
): string {
  const color = options?.colorize ?? options?.color ?? true
  const severity = devSeverity(event)
  const icon =
    severity === 'error'
      ? paint('✗', 'red', color)
      : severity === 'warn'
        ? paint('!', 'yellow', color)
        : paint('✓', 'green', color)

  const target =
    event.kind === 'http'
      ? `${event.method ?? 'HTTP'} ${event.path ?? event.route ?? '/'}`
      : event.kind === 'job'
        ? `JOB ${event.jobName ?? 'unknown'}${event.stepName ? `/${event.stepName}` : ''}`
        : 'SYSTEM'

  const statusText =
    event.statusCode !== undefined
      ? paint(
          String(event.statusCode),
          event.statusCode >= 500 ? 'red' : event.statusCode >= 400 ? 'yellow' : 'green',
          color,
        )
      : ''

  const metaParts = [
    `${event.durationMs}ms`,
    `db=${event.dbQueries}`,
    ...(event.txDurationMs > 0 ? [`tx=${event.txDurationMs}ms`] : []),
    `trace=${event.traceId}`,
    ...(event.cedarPolicy ? [`policy=${event.cedarPolicy}`] : []),
  ]

  const lines: string[] = [
    [
      icon,
      paint(target, 'bold', color),
      ...(statusText ? [statusText] : []),
      paint(metaParts.join(' '), 'dim', color),
    ].join(' '),
  ]

  appendAiSummary(lines, event.fields, color)

  for (const warning of event.warnings) {
    lines.push(`  ${paint(`⚠ ${warning}`, 'yellow', color)}`)
  }

  if (event.errorTag !== undefined) {
    const tagLine = event.errorCode ? `${event.errorTag} (${event.errorCode})` : event.errorTag
    lines.push(`  ${paint(`error: ${tagLine}`, 'red', color)}`)
    if (event.why) {
      lines.push(`  ${paint('why:', 'cyan', color)} ${event.why}`)
    }
    if (event.fix) {
      lines.push(`  ${paint('fix:', 'green', color)} ${event.fix}`)
    }
  }

  return lines.join('\n')
}

function safeJsonStringify(value: unknown): string {
  // 热路径走无 replacer 的 V8 原生快路径（`collector.finalize` 已归一化 `bigint`）；
  // 仅当调用方绕过收集器直接传入含 `bigint` 的载荷时，在 catch 中无损回退。
  try {
    return JSON.stringify(value)
  } catch {
    try {
      return JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'bigint' ? item.toString() : item,
      )
    } catch {
      return '{"severityText":"ERROR","body":"wide_event_serialization_failed"}'
    }
  }
}

const OTLP_ATTRIBUTE_MAP = [
  ['requestId', 'verluma.request_id'],
  ['otelTraceId', 'verluma.otel_trace_id'],
  ['otelSpanId', 'verluma.otel_span_id'],
  ['sampled', 'verluma.sampled'],
  ['method', 'http.method'],
  ['path', 'url.path'],
  ['route', 'http.route'],
  ['statusCode', 'http.status_code'],
  ['userId', 'enduser.id'],
  ['departmentId', 'verluma.department_id'],
  ['cedarPolicy', 'verluma.cedar_policy'],
  ['jobName', 'verluma.job_name'],
  ['stepName', 'verluma.step_name'],
  ['errorTag', 'error.type'],
  ['errorCode', 'verluma.error_code'],
  ['why', 'verluma.why'],
  ['fix', 'verluma.fix'],
] as const satisfies ReadonlyArray<readonly [keyof WideEventPayload, string]>

/**
 * 渲染生产态纯净单行 OTLP 风格结构化 JSON 日志。
 * 业务自定义 `fields` 展开在可信标准 OTLP 属性之前，避免业务字段覆写 `kind`/`enduser.id` 等核心遥测键。
 */
export function formatProdWideEventJson(event: WideEventPayload): string {
  const body =
    event.kind === 'http'
      ? `${event.method ?? 'HTTP'} ${event.path ?? event.route ?? '/'}`
      : event.kind === 'job'
        ? `${event.jobName ?? 'job'}${event.stepName ? `.${event.stepName}` : ''}`
        : 'system.event'

  const attributes = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(event.fields)) {
    if (key !== '__proto__') {
      attributes[key] = value
    }
  }
  attributes.kind = event.kind
  attributes['verluma.duration_ms'] = event.durationMs
  attributes['verluma.db_queries'] = event.dbQueries
  attributes['verluma.tx_duration_ms'] = event.txDurationMs
  if (event.warnings.length > 0) {
    attributes['verluma.warnings'] = event.warnings
  }
  for (const [prop, attrKey] of OTLP_ATTRIBUTE_MAP) {
    const val = event[prop]
    if (val !== undefined) {
      attributes[attrKey] = val
    }
  }

  return safeJsonStringify({
    timestamp: event.timestamp,
    severityText: resolveSeverity(event),
    traceId: event.traceId,
    body,
    attributes,
  })
}

/**
 * 基于 `pino.destination`（底层 `sonic-boom`）的惰性异步缓冲 NDJSON 目标：
 * 停机或 Scope 释放时调用 `end()` 并等待 `close`，确保全量刷盘且彻底释放句柄（避免 Windows `EBUSY`）。
 */
function createPinoNdjsonDestination(ndjsonPath: string, flushDelayMs: number) {
  let stream: ReturnType<typeof pino.destination> | undefined
  let closed = false
  let failed = false

  const getStream = () => {
    if (!stream) {
      stream = pino.destination({
        dest: ndjsonPath,
        sync: false,
        mkdir: true,
        minLength: NDJSON_MIN_LENGTH_BYTES,
        maxLength: NDJSON_MAX_BUFFER_BYTES,
        // 至少 1ms 确保定期刷盘激活，同时让 `flush(cb)` 在 `minLength > 0` 下正常工作
        periodicFlush: Math.max(1, flushDelayMs),
      })
      // 开发态落盘失败不得影响主请求链路
      stream.on('error', () => {
        failed = true
      })
    }
    return stream
  }

  return {
    write(line: string) {
      if (!closed && !failed) {
        getStream().write(line)
      }
    },
    flush: () => {
      if (!stream || closed || failed) {
        return Promise.resolve()
      }
      const current = stream
      return new Promise<void>((resolve) => {
        const done = () => {
          current.off('close', done)
          resolve()
        }
        current.once('close', done)
        current.flush(done)
      })
    },
    close: () => {
      if (closed) {
        return Promise.resolve()
      }
      closed = true
      if (!stream || failed) {
        return Promise.resolve()
      }
      const current = stream
      return new Promise<void>((resolve) => {
        const done = () => {
          current.off('close', done)
          current.off('error', done)
          resolve()
        }
        current.once('close', done)
        current.once('error', done)
        current.end()
      })
    },
  }
}

export interface WideEventSinkOptions {
  readonly mode?: 'development' | 'production'
  /** 开发态 NDJSON 落盘路径，默认 `.logs/dev.ndjson`；传 `null` 可关闭文件写入 */
  readonly ndjsonPath?: string | null
  /** 开发态批量聚合刷盘窗口（毫秒），默认 25ms */
  readonly ndjsonFlushDelayMs?: number
  readonly color?: boolean
  /** 已通过开发通道发送时抑制重复终端输出，落盘照常。 */
  readonly sendSummary?: (event: WideEventPayload) => boolean
  readonly writeLine?: (line: string) => void
}

export interface WideEventSinkShape {
  readonly emit: (event: WideEventPayload) => Effect.Effect<void>
  /**
   * 同步快路径：允许 HTTP `onResponse` 钩子在不启动额外 Effect Fiber 的情况下直接写出
   * （生产态纯 stdout JSON；开发态同步写终端并将 NDJSON 入队批量异步落盘）。
   * 注意：若外部以 `{ ...sink, emit }` 装饰已有实例，需同步包装或显式置空 `emitSync` 避免绕过拦截。
   */
  readonly emitSync?: (event: WideEventPayload) => void
}

/**
 * 宽事件单一输出出口：开发态渲染彩色终端摘要并批量异步落盘 `.logs/dev.ndjson`，生产态输出纯净 OTLP JSON。
 */
export class WideEventSink extends Context.Service<WideEventSink, WideEventSinkShape>()(
  '@verluma/runtime/WideEventSink',
) {
  static layer(options?: WideEventSinkOptions) {
    return Layer.effect(
      WideEventSink,
      Effect.gen(function* () {
        const mode = options?.mode ?? 'development'
        const color = options?.color ?? process.stdout.isTTY === true
        const ndjsonPath =
          options?.ndjsonPath === undefined
            ? mode === 'development'
              ? '.logs/dev.ndjson'
              : null
            : options.ndjsonPath
        const flushDelayMs = Math.max(
          0,
          options?.ndjsonFlushDelayMs ?? DEFAULT_NDJSON_FLUSH_DELAY_MS,
        )
        const writeLine =
          options?.writeLine ??
          ((line: string) => {
            process.stdout.write(`${line}\n`)
          })

        const skipDevLine = (event: WideEventPayload) =>
          (event.kind === 'http' &&
            event.method === 'GET' &&
            event.route === '/readyz' &&
            event.statusCode === 200 &&
            devSeverity(event) === 'info') ||
          options?.sendSummary?.(event)

        if (mode === 'production' || ndjsonPath === null) {
          const formatLine =
            mode === 'production'
              ? formatProdWideEventJson
              : (event: WideEventPayload) => formatDevWideEvent(event, { color })
          const emitSync = (event: WideEventPayload) => {
            if (mode === 'production' || !skipDevLine(event)) {
              writeLine(formatLine(event))
            }
          }
          return WideEventSink.of({
            emitSync,
            emit: (event) =>
              Effect.sync(() => {
                emitSync(event)
              }),
          })
        }

        const destination = createPinoNdjsonDestination(ndjsonPath, flushDelayMs)
        // 停机或 Scope 释放时刷出所有尚未落盘的缓冲日志并关闭文件句柄，避免丢尾事件与 Windows EBUSY
        yield* Effect.addFinalizer(() =>
          Effect.tryPromise(() => destination.close()).pipe(Effect.ignore),
        )

        const emitSync = (event: WideEventPayload) => {
          // 仅当有完整文件记录时才省略空跑摘要，重试和异常始终可见。
          const quiet =
            event.kind === 'job' &&
            event.stepName === 'attempt-1' &&
            event.statusCode === 200 &&
            event.fields['jobIdle'] === true &&
            resolveSeverity(event) === 'INFO'
          if (!quiet && !skipDevLine(event)) {
            writeLine(formatDevWideEvent(event, { color }))
          }
          destination.write(`${safeJsonStringify(event)}\n`)
        }

        const emit = Effect.fnUntraced(function* (event: WideEventPayload) {
          yield* Effect.sync(() => {
            emitSync(event)
          })
          yield* Effect.tryPromise(() => destination.flush()).pipe(Effect.ignore)
        })

        return WideEventSink.of({ emit, emitSync })
      }),
    )
  }
}
