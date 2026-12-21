#!/usr/bin/env node
/**
 * 开发态宽事件查询 CLI（AI Agent 的运行时自验证入口）。
 *
 * 用法：
 *   pnpm logs                              # 最近 20 条宽事件
 *   pnpm logs --trace <traceId>         # 按业务或 OTel 追踪标识查询
 *   pnpm logs --errors --limit 50       # 最近 50 条错误
 *   pnpm logs --warnings                # 告警事件
 *   pnpm logs --status 5xx --summary    # 聚合 5xx 状态
 *   pnpm logs --follow                  # 持续跟踪新事件
 */
import { watch } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Clock, Effect } from 'effect'

import {
  devSeverity,
  formatDevWideEvent,
  type WideEventPayload,
} from '../../libs/runtime/src/wide-event.ts'
import { errorMessage, runScript, tryAsync, trySync } from '../effect-script.ts'

const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  allowPositionals: false,
  options: {
    file: { type: 'string' },
    trace: { type: 'string' },
    request: { type: 'string' },
    run: { type: 'string' },
    issues: { type: 'boolean', default: false },
    status: { type: 'string' },
    path: { type: 'string' },
    job: { type: 'string' },
    kind: { type: 'string' },
    errors: { type: 'boolean', default: false },
    warnings: { type: 'boolean', default: false },
    'min-db': { type: 'string' },
    'min-tx': { type: 'string' },
    'min-duration': { type: 'string' },
    since: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean', default: false },
    follow: { type: 'boolean', default: false },
    summary: { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
    'no-color': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  console.log(`Verluma 开发态宽事件查询

用法：pnpm logs [选项]

  --file <path>           NDJSON 路径（默认仓库根 .logs/dev.ndjson）
  --trace <id>            按业务 traceId 或 otelTraceId 前缀匹配
  --request <id>          精确匹配 requestId
  --run <id>              精确匹配任务 fields.runId
  --issues                错误和告警（同终端 e）
  --status <spec>         状态码：404、4xx、5xx，可逗号分隔
  --path <text>           按 HTTP 路径包含匹配（忽略大小写）
  --job <text>            按任务名包含匹配（忽略大小写）
  --kind <http|job|system> 按事件类型过滤
  --errors                仅看错误事件（错误标识、超时或 5xx）
  --warnings              仅看告警事件（含 4xx、客户端中止、任务重试）
  --min-db <n>            dbQueries 至少为 n
  --min-tx <ms>           txDurationMs 至少为 ms
  --min-duration <ms>     durationMs 至少为 ms
  --since <时间>          ISO 8601 时间戳或相对时长（如 30s、5m、2h、1d）
  --limit <n|all>         最多输出最近 n 条（默认 20）
  --summary               输出聚合摘要（未显式传 --limit 时统计全量，不截断）
  --json                  输出原始 NDJSON（便于管道处理）
  --verbose               额外输出 fields 明细
  --follow                持续跟踪新事件（Ctrl+C 退出）
  --no-color              关闭 ANSI 颜色

示例：
  pnpm logs --trace 0195b4e2 --verbose
  pnpm logs --warnings --min-duration 500
  pnpm logs --status 5xx --summary`)
  process.exit(0)
}

if (values.summary && values.follow) {
  console.error('✗ --summary 与 --follow 不能同时使用。')
  process.exit(1)
}

function parseNonNegativeNumber(raw: string | undefined, label: string) {
  if (raw === undefined) {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.error(`✗ ${label} 必须是非负数字，收到：${raw}`)
    process.exit(1)
  }
  return parsed
}

function parseLimit(raw: string | undefined) {
  if (raw === 'all') {
    return Number.POSITIVE_INFINITY
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`✗ --limit 必须是正整数或 all，收到：${raw}`)
    process.exit(1)
  }
  return parsed
}

function parseStatusSpec(raw: string | undefined) {
  if (!raw) {
    return null
  }
  const parts = raw.split(',').map((part) => part.trim())
  for (const part of parts) {
    if (!/^\d{3}$/.test(part) && !/^\dxx$/.test(part)) {
      console.error(`✗ --status 仅支持 3 位状态码或 4xx/5xx，收到：${part}`)
      process.exit(1)
    }
  }
  return parts
}

function parseSince(raw: string | undefined) {
  if (!raw) {
    return null
  }
  try {
    const relative = /^(\d+)([smhd])$/.exec(raw)
    if (relative) {
      const unit = relative[2]
      const seconds = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400
      return Temporal.Instant.fromEpochMilliseconds(
        Effect.runSync(Clock.currentTimeMillis),
      ).subtract({ seconds: Number(relative[1]) * seconds })
    }
    return Temporal.Instant.from(raw)
  } catch {
    console.error(`✗ --since 必须是 ISO 8601 时间戳或相对时长（如 5m），收到：${raw}`)
    process.exit(1)
  }
}

// --summary 且未显式传 --limit 时统计全量，避免默认 20 条把聚合结果静默截断。
const limit =
  values.limit === undefined
    ? values.summary
      ? Number.POSITIVE_INFINITY
      : 20
    : parseLimit(values.limit)
const statusSpec = parseStatusSpec(values.status)
const since = parseSince(values.since)
const minDb = parseNonNegativeNumber(values['min-db'], '--min-db')
const minTx = parseNonNegativeNumber(values['min-tx'], '--min-tx')
const minDuration = parseNonNegativeNumber(values['min-duration'], '--min-duration')
const color = !values['no-color'] && Boolean(process.stdout.isTTY)

type LoggedWideEvent = Omit<WideEventPayload, 'fields'> & Partial<Pick<WideEventPayload, 'fields'>>

function isWideEvent(value: unknown): value is LoggedWideEvent {
  return (
    value !== null &&
    typeof value === 'object' &&
    'traceId' in value &&
    'timestamp' in value &&
    'durationMs' in value &&
    'dbQueries' in value &&
    'txDurationMs' in value &&
    'warnings' in value &&
    typeof value.traceId === 'string' &&
    typeof value.timestamp === 'string' &&
    typeof value.durationMs === 'number' &&
    typeof value.dbQueries === 'number' &&
    typeof value.txDurationMs === 'number' &&
    Array.isArray(value.warnings)
  )
}

function parseNdjson(content: string, { dropIncompleteTail = false } = {}) {
  const lines = content.split('\n')
  // 末尾换行产生的空串应丢弃；若文件末尾没有换行符，最后一条可能是完整日志，
  // 仅在 --follow 增量读取时才丢弃这个可能是半行的尾行，避免丢失有效事件。
  const endsWithNewline = content.endsWith('\n')
  const completeLines = endsWithNewline || dropIncompleteTail ? lines.slice(0, -1) : lines
  const events: LoggedWideEvent[] = []
  let malformed = 0

  for (const line of completeLines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      continue
    }
    try {
      const parsed = JSON.parse(trimmed)
      if (isWideEvent(parsed)) {
        if (matchesEvent(parsed)) {
          events.push(parsed)
          // 保留最近的匹配项，避免查询少量记录时仍持有整份历史对象。
          if (events.length >= limit * 2) {
            events.splice(0, limit)
          }
        }
      } else {
        malformed += 1
      }
    } catch {
      malformed += 1
    }
  }

  return { events: events.slice(-limit), malformed }
}

function matchesStatus(event: LoggedWideEvent, spec: string[] | null) {
  if (!spec) {
    return true
  }
  const statusCode = event.statusCode
  if (typeof statusCode !== 'number') {
    return false
  }
  return spec.some((part) =>
    part.endsWith('xx')
      ? Math.floor(statusCode / 100) === Number(part[0])
      : String(statusCode) === part,
  )
}

function matchesEvent(event: LoggedWideEvent) {
  if (
    values.trace &&
    !event.traceId.startsWith(values.trace) &&
    !(typeof event.otelTraceId === 'string' && event.otelTraceId.startsWith(values.trace))
  ) {
    return false
  }
  if (values.request && event.requestId !== values.request) {
    return false
  }
  if (values.run && (event.kind !== 'job' || event.fields?.['runId'] !== values.run)) {
    return false
  }
  if (!matchesStatus(event, statusSpec)) {
    return false
  }
  if (values.kind && event.kind !== values.kind) {
    return false
  }
  if (
    values.path &&
    !String(event.path ?? event.route ?? '')
      .toLowerCase()
      .includes(values.path.toLowerCase())
  ) {
    return false
  }
  if (
    values.job &&
    !String(event.jobName ?? '')
      .toLowerCase()
      .includes(values.job.toLowerCase())
  ) {
    return false
  }
  if (values.issues || values.errors || values.warnings) {
    const level = devSeverity(event)
    if (
      level === 'info' ||
      !(values.issues || (level === 'error' ? values.errors : values.warnings))
    ) {
      return false
    }
  }
  if (minDb !== undefined && event.dbQueries < minDb) {
    return false
  }
  if (minTx !== undefined && event.txDurationMs < minTx) {
    return false
  }
  if (minDuration !== undefined && event.durationMs < minDuration) {
    return false
  }
  if (since) {
    try {
      if (Temporal.Instant.compare(event.timestamp, since) < 0) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

function formatEvent(event: LoggedWideEvent) {
  if (values.json) {
    return JSON.stringify(event)
  }
  const fields = event.fields ?? {}
  const lines = [formatDevWideEvent({ ...event, fields }, { color })]
  if (values.verbose) {
    lines.push(`  fields: ${JSON.stringify(fields)}`)
  }
  return lines.join('\n')
}

function summarize(events: LoggedWideEvent[]) {
  const statusCounts = new Map<string, number>()
  let errorCount = 0
  let warningCount = 0
  let totalDuration = 0
  let totalDbQueries = 0

  for (const event of events) {
    const statusKey = String(event.statusCode ?? '-')
    statusCounts.set(statusKey, (statusCounts.get(statusKey) ?? 0) + 1)
    const level = devSeverity(event)
    if (level === 'error') {
      errorCount += 1
    }
    if (level === 'warn') {
      warningCount += 1
    }
    totalDuration += event.durationMs
    totalDbQueries += event.dbQueries
  }

  const slowest = [...events].sort((left, right) => right.durationMs - left.durationMs).slice(0, 5)
  const summary = {
    total: events.length,
    errors: errorCount,
    warnings: warningCount,
    avgDurationMs: events.length === 0 ? 0 : Math.round(totalDuration / events.length),
    totalDbQueries,
    statusCounts: Object.fromEntries(
      [...statusCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    slowest: slowest.map((event) => ({
      traceId: event.traceId,
      kind: event.kind,
      target:
        event.kind === 'http'
          ? `${event.method ?? 'HTTP'} ${event.path ?? event.route ?? '/'}`
          : event.kind === 'job'
            ? `${event.jobName ?? 'job'}${event.stepName ? `.${event.stepName}` : ''}`
            : 'system',
      durationMs: event.durationMs,
      dbQueries: event.dbQueries,
      txDurationMs: event.txDurationMs,
      warnings: event.warnings,
    })),
  }

  if (values.json) {
    return JSON.stringify(summary, null, 2)
  }

  const lines = [
    `总事件 ${summary.total} · 错误 ${summary.errors} · 告警 ${summary.warnings} · 平均耗时 ${summary.avgDurationMs}ms · DB 查询 ${summary.totalDbQueries}`,
    `状态码：${
      Object.entries(summary.statusCounts)
        .map(([status, count]) => `${status}=${count}`)
        .join(' ') || '-'
    }`,
    '最慢事件：',
  ]
  for (const event of summary.slowest) {
    lines.push(
      `  - ${event.durationMs}ms db=${event.dbQueries} tx=${event.txDurationMs}ms ${event.target} trace=${event.traceId}${
        event.warnings.length > 0 ? ` [${event.warnings.join(', ')}]` : ''
      }`,
    )
  }
  return lines.join('\n')
}

// 只读仓库根 `.logs`（runtime 已锚定到仓库根目录）。
const DEFAULT_LOG_PATH = '.logs/dev.ndjson'
const filePath = values.file ?? DEFAULT_LOG_PATH
const main = Effect.gen(function* () {
  const initialRead = yield* Effect.result(tryAsync((signal) => readFile(filePath, { signal })))
  if (initialRead._tag === 'Failure') {
    console.error(`✗ 无法读取 ${filePath}：${errorMessage(initialRead.failure)}`)
    console.error(
      '  先启动 `pnpm dev`（或 `pnpm --filter @verluma/api dev`）产生开发态宽事件，或用 --file 指定路径。',
    )
    return 1
  }

  const initialBuffer = initialRead.success
  const initial = initialBuffer.toString('utf8')
  const parsedInitial = parseNdjson(initial, { dropIncompleteTail: values.follow })
  const selected = parsedInitial.events

  if (values.summary) {
    console.log(summarize(selected))
  } else {
    for (const event of selected) {
      console.log(formatEvent(event))
    }
  }

  if (parsedInitial.malformed > 0) {
    console.error(`! 跳过 ${parsedInitial.malformed} 行无法解析或字段不完整的 NDJSON。`)
  }

  if (!values.follow) {
    if (selected.length === 0) {
      console.error('! 没有匹配的宽事件。检查过滤条件或 .logs/dev.ndjson 是否为空。')
    }
    return 0
  }

  return yield* follow(initialBuffer)
})

const follow = Effect.fnUntraced(function* (initialBuffer: Buffer) {
  // 增量 tail：只从上次读取的字节偏移继续读新增内容，避免每 500ms 全量读盘。
  let offset = initialBuffer.length
  // 未完成尾行按原始字节缓冲（保留可能被截断的多字节字符），拼上后续写入后再解码。
  let remainder =
    initialBuffer.lastIndexOf(0x0a) === -1
      ? initialBuffer
      : initialBuffer.subarray(initialBuffer.lastIndexOf(0x0a) + 1)
  let reading = false
  let pendingRead = false

  function emitLine(line: string) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // oxlint-disable-next-line verluma/no-empty-catch -- 跟随日志时跳过这一行损坏的 NDJSON，继续读取后续事件。
      return
    }
    if (!isWideEvent(parsed) || !matchesEvent(parsed)) {
      return
    }
    console.log(formatEvent(parsed))
  }

  async function readOnce() {
    const stats = await stat(filePath)
    if (stats.size < offset) {
      offset = 0
      remainder = Buffer.alloc(0)
      console.error('! 检测到日志文件被截断/轮转，从头开始跟踪。')
    }
    if (stats.size === offset) {
      return
    }

    const handle = await open(filePath, 'r')
    try {
      const length = stats.size - offset
      const buffer = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      offset += bytesRead
      const combined = Buffer.concat([remainder, buffer.subarray(0, bytesRead)])
      const lastNewline = combined.lastIndexOf(0x0a)
      if (lastNewline === -1) {
        remainder = combined
        return
      }
      remainder = combined.subarray(lastNewline + 1)
      for (const line of combined.subarray(0, lastNewline).toString('utf8').split('\n')) {
        emitLine(line)
      }
    } finally {
      await handle.close()
    }
  }

  async function drainNewBytes() {
    if (reading) {
      pendingRead = true
      return
    }
    reading = true
    try {
      await readOnce()
    } catch (error) {
      // 文件轮转时允许短暂消失，其余读取错误给出诊断，后续轮询仍会重试。
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        console.error(`读取日志失败：${errorMessage(error)}`)
      }
    } finally {
      reading = false
      if (pendingRead) {
        pendingRead = false
        void drainNewBytes()
      }
    }
  }

  // 目录监听捕获追加和轮转，定时扫描弥补 watch 漏报。
  yield* Effect.scoped(
    Effect.gen(function* () {
      const watched = yield* Effect.result(
        Effect.acquireRelease(
          trySync(() =>
            watch(dirname(filePath), (_event, filename) => {
              if (filename === null || String(filename) === basename(filePath)) {
                void drainNewBytes()
              }
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        ),
      )
      if (watched._tag === 'Success') {
        // 文件监听失败时由定时扫描继续跟进。
        watched.success.on('error', () => undefined)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => setInterval(() => void drainNewBytes(), 2_000)),
        (timer) => Effect.sync(() => clearInterval(timer)),
      )
      yield* Effect.callback<void>((resume) => {
        const cleanup = Effect.sync(() => {
          process.off('SIGINT', interrupt)
          process.off('SIGTERM', interrupt)
        })
        const interrupt = () => resume(cleanup)
        process.once('SIGINT', interrupt)
        process.once('SIGTERM', interrupt)
        return cleanup
      })
    }),
  )
})

await runScript(main)
