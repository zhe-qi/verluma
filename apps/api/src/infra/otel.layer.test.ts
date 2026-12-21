import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import { PGlite } from '@electric-sql/pglite'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { sql } from 'drizzle-orm'
import { Cause, Effect, Exit, Layer, Logger, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { DbService } from './db.layer.ts'
import * as devEvents from './dev-events.ts'
import { parseEnv } from './env.ts'
import { buildLiteOtelLayer, buildOtelLayer, otelLayerEmpty } from './otel.layer.ts'

describe('otel.layer：@effect/opentelemetry NodeSdk 真实导出 Effect Span', () => {
  it('ManagedRuntime + NodeSdk.layer 将 Effect.withSpan 导出为真实 OTel Span', async () => {
    const exporter = new InMemorySpanExporter()
    const runtime = ManagedRuntime.make(
      NodeSdk.layer(() => ({
        resource: { serviceName: 'verluma-otel-test' },
        spanProcessor: new SimpleSpanProcessor({ exporter }),
      })),
    )

    try {
      const result = await runtime.runPromise(
        Effect.succeed(42).pipe(
          Effect.withSpan('verluma.test.span', {
            attributes: { 'verluma.test.kind': 'unit' },
          }),
        ),
      )
      expect(result).toBe(42)

      const spans = exporter.getFinishedSpans()
      expect(spans).toHaveLength(1)
      expect(spans[0]?.name).toBe('verluma.test.span')
      expect(spans[0]?.attributes['verluma.test.kind']).toBe('unit')
      expect(spans[0]?.resource.attributes['service.name']).toBe('verluma-otel-test')
      expect(spans[0]?.spanContext().traceId).toHaveLength(32)
    } finally {
      await runtime.dispose()
    }
  })
})

it('轻量模式只输出白名单 Span 名称，查询与异常泄露检查覆盖本地处理器', async () => {
  expect(buildLiteOtelLayer()).toBe(otelLayerEmpty)
  const enabled = vi.spyOn(devEvents, 'devTracing').mockReturnValue(true)
  const send = vi.spyOn(devEvents, 'emitDevSpan').mockImplementation(() => {})
  const runtime = ManagedRuntime.make(buildLiteOtelLayer())
  const marker = randomUUID()
  try {
    const result = await runtime.runPromiseExit(
      Effect.gen(function* () {
        yield* Effect.void.pipe(
          Effect.withSpan(marker, {
            attributes: { 'db.query.text': `select * from "params" where key = '${marker}'` },
          }),
        )
        yield* Effect.void.pipe(
          Effect.withSpan(marker, {
            attributes: { 'db.query.text': `update "private_${marker}" set field = $1` },
          }),
        )
        yield* Effect.void.pipe(Effect.withSpan(marker))
        return yield* Effect.die(new Error(marker))
      }).pipe(Effect.withSpan('params.listPublic')),
    )
    expect(Exit.isFailure(result)).toBe(true)
    const spans = send.mock.calls.map(([span]) => span)
    expect(JSON.stringify(spans).includes(marker)).toBe(false)
    expect(spans.map((span) => span.name)).toEqual([
      'SQL SELECT params',
      'SQL UPDATE',
      '未命名调用',
      'params.listPublic',
    ])
    expect(spans[3]?.status.code).toBe(SpanStatusCode.ERROR)
    expect(spans[0]?.parentSpanContext?.spanId).toBe(spans[3]?.spanContext().spanId)
    enabled.mockReturnValue(false)
    await runtime.runPromise(Effect.void.pipe(Effect.withSpan('rpc.handler')))
    expect(send).toHaveBeenCalledTimes(4)
  } finally {
    await runtime.dispose()
    enabled.mockRestore()
    send.mockRestore()
  }
})

it.each([false, true])(
  '开发环境仅显式启用时外发日志与追踪，控制台始终可用（外发 %s）',
  async (enabled) => {
    const collector = Fastify({ logger: false })
    const paths = new Set<string>()
    collector.post('/v1/:signal', async (req) => {
      paths.add(req.url)
      return {}
    })
    const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    const endpoint = await collector.listen({ host: '127.0.0.1', port: 0 })
    const tracing = vi.spyOn(devEvents, 'devTracing').mockReturnValue(true)
    const send = vi.spyOn(devEvents, 'emitDevSpan').mockImplementation(() => {})
    try {
      const env = parseEnv({
        ...defaults,
        NODE_ENV: 'development',
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        DEV_OTLP_ENABLED: enabled ? 'true' : undefined,
      })
      await Effect.runPromise(
        Effect.logInfo('本地验证').pipe(
          Effect.withSpan('rpc.handler'),
          Effect.provide(buildOtelLayer(env)),
        ),
      )
      expect(send).toHaveBeenCalled()
      expect(paths).toEqual(new Set(enabled ? ['/v1/logs', '/v1/traces'] : []))
    } finally {
      tracing.mockRestore()
      send.mockRestore()
      await collector.close()
    }
  },
)

interface ExportedSpan {
  name: string
  traceId: string
  spanId: string
  parentSpanId?: string
  status: { code: number; message?: string }
  events: { name: string; attributes?: { key: string; value: { stringValue?: string } }[] }[]
}

interface ExportedLog {
  traceId: string
  spanId: string
  severityText: string
  body?: { stringValue?: string }
}

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']
for (const backend of ['PGlite', 'PostgreSQL']) {
  it.skipIf(backend === 'PostgreSQL' && !pgUrl)(
    `${backend} 转换失败与嵌套异常在 OTLP 父子追踪和日志均不泄露绑定值`,
    async () => {
      const collector = Fastify({ logger: false })
      const traces: { resourceSpans: { scopeSpans: { spans: ExportedSpan[] }[] }[] }[] = []
      const logs: { resourceLogs: { scopeLogs: { logRecords: ExportedLog[] }[] }[] }[] = []
      collector.post('/v1/traces', async (req) => {
        traces.push(req.body as (typeof traces)[number])
        return {}
      })
      collector.post('/v1/logs', async (req) => {
        logs.push(req.body as (typeof logs)[number])
        return {}
      })
      const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
      const endpoint = await collector.listen({ host: '127.0.0.1', port: 0 })
      const pg = backend === 'PGlite' ? new PGlite() : undefined
      const db = pg ? DbService.layerPglite(pg) : DbService.layerPostgres(pgUrl!, { max: 1 })
      // 只让合成值进入回环接收器，保留 Effect 将日志复制到 Span 事件的默认行为。
      const telemetry = buildOtelLayer({
        ...parseEnv(defaults),
        NODE_ENV: 'production',
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      }).pipe(Layer.provide(Logger.layer([Logger.tracerLogger])))
      const runtime = ManagedRuntime.make(Layer.merge(db, telemetry))
      const binding = randomUUID()
      const marker = randomUUID()
      try {
        const exit = await runtime.runPromiseExit(
          Effect.gen(function* () {
            const service = yield* DbService
            yield* Effect.logInfo('正常记录')
            return yield* service
              .executeRows(sql`SELECT ${binding}::integer`)
              .pipe(Effect.tapCause((cause) => Effect.logError('数据库转换失败', cause)))
          }).pipe(Effect.withSpan('test.convert')),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        await runtime.runPromise(
          Effect.gen(function* () {
            const failure = new Error(marker, { cause: new Error(marker) })
            failure.name = marker
            const span = trace.getTracer('test').startSpan('test.custom')
            span.setAttribute('exception.message', marker)
            span.setAttribute('db.query.text', marker)
            span.setAttribute('db.statement', marker)
            span.setAttribute('db.query.parameter.1', marker)
            span.addEvent('checkpoint', { count: 1 })
            span.recordException(failure)
            span.setStatus({ code: SpanStatusCode.ERROR, message: marker })
            span.end()
            yield* Effect.logError('执行失败', Cause.fail(failure)).pipe(
              Effect.annotateLogs({ detail: marker }),
            )
            yield* Effect.logInfo('低级别异常', Cause.fail(failure))
            yield* Effect.logWarning(`回调失败 ${Cause.pretty(Cause.fail(failure))}`)
          }).pipe(Effect.withSpan('test.logging')),
        )
        await runtime.dispose()
        // 只比较命中与否，断言失败时禁止输出原始异常或整批追踪。
        const spans = traces.flatMap((b) =>
          b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
        )
        const records = logs.flatMap((b) =>
          b.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)),
        )
        const parent = spans.find((s) => s.name === 'test.convert')
        const child = spans.find(
          (s) => s.parentSpanId === parent?.spanId && s.status.code === SpanStatusCode.ERROR,
        )
        const custom = spans.find((s) => s.name === 'test.custom')
        const logging = spans.find((s) => s.name === 'test.logging')
        for (const span of [parent, child, custom]) {
          expect(span?.status.code).toBe(SpanStatusCode.ERROR)
          expect(span?.events.some((event) => event.name === 'exception')).toBe(true)
          expect.soft(Boolean(span?.status.message)).toBe(false)
        }
        expect(parent?.traceId).toHaveLength(32)
        expect(parent?.spanId).toHaveLength(16)
        expect(child?.spanId).not.toBe(parent?.spanId)
        expect(records.some((r) => r.severityText === 'Error' && r.spanId === parent?.spanId)).toBe(
          true,
        )
        expect(child?.traceId).toBe(parent?.traceId)
        expect(logging?.events.some((e) => e.name === 'effect.log')).toBe(true)
        expect(
          custom?.events.some(
            (e) => e.name === 'checkpoint' && e.attributes?.some((a) => a.key === 'count'),
          ),
        ).toBe(true)
        expect(
          records.some((r) => r.body?.stringValue === '正常记录' && r.traceId === parent?.traceId),
        ).toBe(true)
        for (const level of ['Error', 'Warn', 'Info']) {
          expect(
            records.some(
              (r) =>
                r.severityText === level &&
                r.traceId === logging?.traceId &&
                r.spanId === logging.spanId,
            ),
          ).toBe(true)
        }
        for (const [signal, payload] of Object.entries({ traces, logs })) {
          expect.soft(JSON.stringify(payload).includes(binding), signal + ' SQL').toBe(false)
          expect.soft(JSON.stringify(payload).includes(marker), signal + ' exception').toBe(false)
        }
        const attributes = parent?.events.find((e) => e.name === 'exception')?.attributes
        const errorType = attributes?.find((a) => a.key === 'exception.type')?.value.stringValue
        const stack = attributes?.find((a) => a.key === 'exception.stacktrace')?.value.stringValue
        expect(errorType === 'INTERNAL_SERVER_ERROR').toBe(true)
        expect(stack?.includes('db.layer.ts:')).toBe(true)
      } finally {
        await runtime.dispose()
        await pg?.close()
        await collector.close()
      }
    },
  )
}
