import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { assert, describe, it } from '@effect/vitest'
import { Effect, Predicate } from 'effect'
import { expectTypeOf } from 'vitest'

import {
  type WideEventPayload,
  WideEventSink,
  annotateWideEvent,
  createWideEventCollector,
  formatDevWideEvent,
  formatProdWideEventJson,
  recordWideEventCedarPolicy,
  recordWideEventDbQuery,
  recordWideEventError,
  recordWideEventTx,
  redactCredentials,
  withWideEvent,
} from './wide-event.ts'

describe('WideEventCollector & WideEventSink', () => {
  it('生产日志识别无状态码的超时与断开，任务重试保持原级别', () => {
    const severity = (fields: Record<string, unknown>, kind: 'http' | 'job' = 'http') => {
      const event = createWideEventCollector({ kind, traceId: 'severity', startedAtMs: 0 })
      event.addFields(fields)
      return JSON.parse(formatProdWideEventJson(event.finalize(1))).severityText
    }
    assert.equal(severity({ connectionTimedOut: true }), 'ERROR')
    assert.equal(severity({ clientAborted: true }), 'WARN')
    assert.equal(severity({ connectionTimedOut: true, clientAborted: true }), 'ERROR')
    assert.equal(severity({ attempt: 2 }, 'job'), 'INFO')
  })

  it('归一化后的值不再保留输入类型', () => {
    const result = redactCredentials(42n)
    expectTypeOf(result).toBeUnknown()
    assert.strictEqual(result, '42')
    assert.deepStrictEqual(redactCredentials(new Set([1, 2])), [1, 2])
  })

  it('归一化限制深度、共享节点预算与 UTF-8 字符串长度', () => {
    const deep = Array.from({ length: 500 }, (_, index) => index).reduce<unknown>(
      (child) => ({ child }),
      { bottom: '深层原值' },
    )
    const wide = Array.from({ length: 10_000 }, () => ({ labels: new Set(['项目']) }))
    const input = { deep, long: '汉🙂'.repeat(8_000), wide }
    const result = redactCredentials(input)
    assert(Predicate.isObject(result))
    assert(Array.isArray(result.wide))
    assert(typeof result.long === 'string')
    assert.include(JSON.stringify(result.deep), '[Truncated]')
    assert.notInclude(JSON.stringify(result.deep), '深层原值')
    assert.isBelow(result.wide.length, 256)
    assert.isAtMost(Buffer.byteLength(result.long), 2_048)
    assert.notInclude(result.long, '\ufffd')
    assert.isTrue(result.long.endsWith('[Truncated]'))
  })

  it('静态 redactCredentials 递归抹除硬凭证并安全处理循环引用', () => {
    const circular: Record<string, unknown> = {
      username: 'alice',
      password: 'secret-password',
      nested: {
        authorization: 'Bearer abc',
        cookie: 'sid=123',
        otpCode: '888888',
        api_key: 'sk-live-123',
        safeField: 'visible',
      },
      items: [{ token: 't1', label: 'ok' }],
    }
    circular.self = circular

    const sanitized = redactCredentials(circular)
    assert(Predicate.isObject(sanitized))
    assert.strictEqual(sanitized.username, 'alice')
    assert.strictEqual(sanitized.password, '[REDACTED]')
    assert.strictEqual(sanitized.self, '[Circular]')

    const nested = sanitized.nested as Record<string, unknown>
    assert.strictEqual(nested.authorization, '[REDACTED]')
    assert.strictEqual(nested.cookie, '[REDACTED]')
    assert.strictEqual(nested.otpCode, '[REDACTED]')
    assert.strictEqual(nested.api_key, '[REDACTED]')
    assert.strictEqual(nested.safeField, 'visible')

    const items = sanitized.items as Array<Record<string, unknown>>
    assert.strictEqual(items[0]?.token, '[REDACTED]')
    assert.strictEqual(items[0]?.label, 'ok')
  })

  it('redactCredentials 正确展开非循环共享引用（DAG）并归一化 bigint，不污染原对象', () => {
    const shared = { label: 'shared', count: 42n }
    const input: Record<string, unknown> = {
      first: shared,
      second: shared,
      secretKey: 'plain-secret',
    }

    const sanitized = redactCredentials(input)
    assert(Predicate.isObject(sanitized))
    assert.strictEqual(sanitized.secretKey, '[REDACTED]')
    assert.deepStrictEqual(sanitized.first, { label: 'shared', count: '42' })
    assert.deepStrictEqual(sanitized.second, { label: 'shared', count: '42' })
    // 原对象不被就地改写
    assert.strictEqual(input.secretKey, 'plain-secret')
    assert.strictEqual(shared.count, 42n)
  })

  it('redactCredentials 与 formatProdWideEventJson 忽略 __proto__ 键以防原型污染', () => {
    const raw = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as Record<string, unknown>
    const sanitized = redactCredentials(raw)
    assert(Predicate.isObject(sanitized))
    assert.strictEqual(sanitized.safe, 'ok')
    assert.isFalse(Object.hasOwn(sanitized, '__proto__'))
    assert.isUndefined(({} as Record<string, unknown>).polluted)

    const line = formatProdWideEventJson({
      kind: 'http',
      timestamp: '2026-11-27T00:00:00Z',
      traceId: 'trace-proto',
      durationMs: 1,
      dbQueries: 0,
      txDurationMs: 0,
      warnings: [],
      fields: raw,
    })
    assert.isFalse(line.includes('__proto__'))
    assert.isTrue(line.includes('"safe":"ok"'))
  })

  it('formatProdWideEventJson 支持直接传入含 bigint 的载荷且业务 fields 不可覆写核心 OTLP 键', () => {
    const line = formatProdWideEventJson({
      kind: 'http',
      timestamp: '2026-11-27T00:00:00Z',
      traceId: 'trace-bigint',
      requestId: 'request',
      otelTraceId: '1234567890abcdef1234567890abcdef',
      otelSpanId: '1234567890abcdef',
      sampled: false,
      method: 'POST',
      path: '/api/orders',
      statusCode: 201,
      userId: 'u-trusted',
      durationMs: 12,
      dbQueries: 2,
      txDurationMs: 4,
      warnings: [],
      fields: {
        kind: 'spoofed',
        'enduser.id': 'spoofed-user',
        'verluma.otel_trace_id': 'spoofed-trace',
        amountFen: 9007199254740993n,
      },
    })

    const parsed = JSON.parse(line) as {
      traceId: string
      severityText: string
      attributes: Record<string, unknown>
    }
    assert.strictEqual(parsed.severityText, 'INFO')
    assert.strictEqual(parsed.traceId, 'trace-bigint')
    assert.strictEqual(parsed.attributes['verluma.request_id'], 'request')
    assert.strictEqual(
      parsed.attributes['verluma.otel_trace_id'],
      '1234567890abcdef1234567890abcdef',
    )
    assert.strictEqual(parsed.attributes['verluma.otel_span_id'], '1234567890abcdef')
    assert.strictEqual(parsed.attributes['verluma.sampled'], false)
    assert.strictEqual(parsed.attributes.kind, 'http')
    assert.strictEqual(parsed.attributes['enduser.id'], 'u-trusted')
    assert.strictEqual(parsed.attributes.amountFen, '9007199254740993')
  })

  it.effect('10 步 AI 宽事件保留汇总和步级指标，并在结构化输出中抹除硬凭证', () =>
    Effect.gen(function* () {
      const tools = [
        'queryUsers',
        'queryRoles',
        'queryDepts',
        'readPageContext',
        'getUser',
        'getRole',
      ]
      const aiFields = {
        aiModelId: 'deepseek-chat',
        aiFinishReason: 'stop',
        aiUsage: { input: 1_420, output: 112, cacheRead: 896 },
        aiStop: { steps: 10, maxSteps: 10, hitMax: true, guardStop: false, aborted: false },
        aiContext: {
          included: 5,
          dropped: 3,
          foldedTools: 1,
          hiddenSources: 0,
          estInput: 1_380,
          budget: 24_000,
          toolBudget: 320,
        },
        aiReplay: {
          total: 8,
          visible: 5,
          hidden: 3,
          permDenied: 1,
          scopeShrunk: 1,
          redactMismatch: 1,
        },
        aiDevMeta: { projVer: 1, redactRules: 2, redactHits: 4 },
        aiSteps: Array.from({ length: 10 }, (_, index) => ({
          i: index + 1,
          outcome: 'completed',
          finish: 'stop',
          tools,
          toolsTruncated: 1,
          errs: 0,
          in: 142,
          cacheIn: 89,
          out: 11,
          ms: 180,
        })),
      }
      const collector = createWideEventCollector({
        kind: 'http',
        traceId: 'trace-ai',
        startedAtMs: 1_000,
        method: 'POST',
        path: '/api/ai/chat',
      })
      collector.set({ statusCode: 200 })
      collector.addFields(aiFields)
      collector.addField('requestHeaders', {
        authorization: 'Bearer fixture-authorization',
        apiKey: 'fixture-api-key',
        accessToken: 'fixture-access-token',
      })
      const event = collector.finalize(2_842)
      const expectedFields = {
        ...aiFields,
        requestHeaders: {
          authorization: '[REDACTED]',
          apiKey: '[REDACTED]',
          accessToken: '[REDACTED]',
        },
      }
      assert.deepStrictEqual(event.fields, expectedFields)

      const plain = formatDevWideEvent(event, { colorize: false })
      const colored = formatDevWideEvent(event, { colorize: true })
      assert.deepStrictEqual(plain.split('\n'), [
        '✓ POST /api/ai/chat 200 1842ms db=0 trace=trace-ai',
        `  ai: model=deepseek-chat finish=stop steps=10/10 tools=[${tools.join(',')}] usage=1420(cache=896)/112`,
        '  ai.ctx: msg=5/8 dropped=3 folded=1 hidden=0 est=1380/24000 redact=2rules/4hits',
      ])
      assert.strictEqual(stripVTControlCharacters(plain), plain)
      assert.notStrictEqual(colored, plain)
      assert.strictEqual(stripVTControlCharacters(colored), plain)

      const prod = formatProdWideEventJson(event)
      assert.notMatch(prod, /[\r\n]/)
      assert.strictEqual(stripVTControlCharacters(prod), prod)
      const parsed = JSON.parse(prod) as { attributes: Record<string, unknown> }
      assert.deepStrictEqual(parsed.attributes, {
        ...expectedFields,
        kind: 'http',
        'verluma.duration_ms': 1_842,
        'verluma.db_queries': 0,
        'verluma.tx_duration_ms': 0,
        'http.method': 'POST',
        'url.path': '/api/ai/chat',
        'http.status_code': 200,
      })

      const tempDir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'verluma-runtime-ai-'))),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      const ndjsonPath = join(tempDir, 'dev.ndjson')
      yield* Effect.gen(function* () {
        const sink = yield* WideEventSink
        yield* sink.emit(event)
      }).pipe(
        Effect.provide(
          WideEventSink.layer({ mode: 'development', ndjsonPath, writeLine: () => undefined }),
        ),
      )
      const ndjson = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
      assert.lengthOf(ndjson.trimEnd().split('\n'), 1)
      const record = JSON.parse(ndjson) as { fields: Record<string, unknown> }
      assert.deepStrictEqual(record.fields, expectedFields)
    }).pipe(Effect.scoped),
  )

  it('AI 摘要容忍缺失或类型异常的统计字段，并汇总失败步骤与断连', () => {
    const collector = createWideEventCollector({
      kind: 'http',
      traceId: 'trace-ai-abort',
      startedAtMs: 0,
    })
    collector.addFields({
      aiModelId: ' \ndeepseek-chat ',
      aiFinishReason: {},
      aiStop: { steps: 3, maxSteps: '10', aborted: true },
      aiSteps: [
        null,
        { outcome: 'failed' },
        { outcome: 'completed', tools: ['queryUsers', 9, 'queryUsers', ''], errs: 2 },
      ],
      aiUsage: { input: 'unavailable', output: Number.NaN, cacheRead: 0 },
      aiContext: [],
    })
    const plain = formatDevWideEvent(collector.finalize(1), { color: false })
    assert.deepStrictEqual(plain.split('\n').slice(1), [
      '  ai: model=deepseek-chat finish=unknown steps=3 tools=[queryUsers] usage=-(cache=0)/- aborted=true errs=3',
    ])

    collector.addField('aiModelId', 42)
    assert.lengthOf(formatDevWideEvent(collector.finalize(2), { color: false }).split('\n'), 1)
  })

  it.effect('策略标签按首次出现的顺序记录', () =>
    Effect.gen(function* () {
      const event = createWideEventCollector({ kind: 'http', traceId: 'policies', startedAtMs: 0 })
      event.recordCedarPolicy(' permit_action_global ')
      assert.strictEqual(event.finalize(1).cedarPolicy, 'permit_action_global')
      yield* withWideEvent(
        event,
        recordWideEventCedarPolicy('permit_action_global, , default_deny, default_deny'),
      )
      assert.strictEqual(event.finalize(2).cedarPolicy, 'permit_action_global,default_deny')
    }),
  )

  it('set 只合并显式观测到的字段，undefined 不清空种子值或先前记录', () => {
    const collector = createWideEventCollector({
      kind: 'http',
      traceId: 'trace-keep',
      startedAtMs: 1_000,
      method: 'GET',
      path: '/api/health',
    })

    collector.set({ method: undefined, statusCode: 204 })
    collector.set({ userId: 'u-1', route: undefined })

    const event = collector.finalize(1_010)
    assert.strictEqual(event.method, 'GET')
    assert.strictEqual(event.path, '/api/health')
    assert.strictEqual(event.statusCode, 204)
    assert.strictEqual(event.userId, 'u-1')
    assert.isFalse('route' in event)
    assert.isFalse('cedarPolicy' in event)
  })

  it('提供单调时钟纳秒基准时，即使墙钟 NTP 回拨仍精确计算 durationMs 并保留墙钟 timestamp', () => {
    const collector = createWideEventCollector({
      kind: 'http',
      traceId: 'trace-monotonic',
      startedAtMs: 1_700_000_010_000,
      startedAtMonotonicNanos: 100_000_000_000n,
      method: 'GET',
      path: '/api/v1/public/params',
    })

    // 模拟 NTP 墙钟回拨 5 秒，而单调时钟正常前进 37.6ms
    const event = collector.finalize(1_700_000_005_000, 100_037_600_000n)
    assert.strictEqual(event.durationMs, 38)
    assert.strictEqual(
      event.timestamp,
      Temporal.Instant.fromEpochMilliseconds(1_700_000_005_000).toString(),
    )
  })

  it.effect('基于 Context.Reference 隔离并发请求的宽事件收集器，并触发 N+1 / 慢事务告警', () =>
    Effect.gen(function* () {
      const reqA = createWideEventCollector({
        kind: 'http',
        traceId: 'trace-a',
        startedAtMs: 1_000,
        method: 'GET',
        path: '/api/rpc/admin/dicts',
      })
      const reqB = createWideEventCollector({
        kind: 'http',
        traceId: 'trace-b',
        startedAtMs: 1_000,
        method: 'POST',
        path: '/api/rpc/admin/params',
      })

      const flowA = Effect.gen(function* () {
        yield* annotateWideEvent({
          statusCode: 200,
          userId: 'u-a',
          cedarPolicy: 'allow-dict-read',
        })
        for (let i = 0; i < 11; i += 1) {
          yield* recordWideEventDbQuery()
        }
        yield* recordWideEventTx(260)
      })

      const flowB = Effect.gen(function* () {
        yield* annotateWideEvent(
          { statusCode: 403, userId: 'u-b' },
          { token: 'must-hide', resource: 'params' },
        )
        yield* recordWideEventDbQuery()
        yield* recordWideEventError({
          errorTag: 'ForbiddenError',
          errorCode: 'FORBIDDEN',
          why: '缺少 param:write 权限',
          fix: '为角色授予 param:write 权限后重试',
        })
      })

      yield* Effect.all([withWideEvent(reqA, flowA), withWideEvent(reqB, flowB)], {
        concurrency: 2,
      })

      const eventA = reqA.finalize(1_320)
      assert.strictEqual(eventA.dbQueries, 11)
      assert.strictEqual(eventA.txDurationMs, 260)
      assert.deepStrictEqual(eventA.warnings, ['suspected N+1', 'slow transaction'])

      const devSummaryA = formatDevWideEvent(eventA, { color: false })
      assert.isTrue(devSummaryA.includes('⚠ suspected N+1'))
      assert.isTrue(devSummaryA.includes('⚠ slow transaction'))

      const eventB = reqB.finalize(1_045)
      assert.strictEqual(eventB.dbQueries, 1)
      assert.strictEqual(eventB.fields.token, '[REDACTED]')
      assert.strictEqual(eventB.fields.resource, 'params')

      const devSummaryB = formatDevWideEvent(eventB, { color: false })
      assert.isTrue(devSummaryB.includes('ForbiddenError (FORBIDDEN)'))
      assert.isTrue(devSummaryB.includes('why: 缺少 param:write 权限'))
      assert.isTrue(devSummaryB.includes('fix: 为角色授予 param:write 权限后重试'))

      const prodLineB = formatProdWideEventJson(eventB)
      assert.isFalse(prodLineB.includes('\n'))
      const parsedProd = JSON.parse(prodLineB) as {
        severityText: string
        traceId: string
        attributes: Record<string, unknown>
      }
      assert.strictEqual(parsedProd.severityText, 'ERROR')
      assert.strictEqual(parsedProd.traceId, 'trace-b')
      assert.strictEqual(parsedProd.attributes.token, '[REDACTED]')
      assert.strictEqual(parsedProd.attributes['error.type'], 'ForbiddenError')
    }),
  )

  it.effect('仅开发终端省略首次成功且无告警的空跑任务，文件和生产输出保留全部事件', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'verluma-idle-')))
      const ndjsonPath = join(dir, 'dev.ndjson')
      const idle = createWideEventCollector({
        kind: 'job',
        traceId: 'idle',
        startedAtMs: 0,
        jobName: 'cleanup',
        stepName: 'attempt-1',
      })
      idle.set({ statusCode: 200 })
      idle.addField('jobIdle', true)
      const event = idle.finalize(10)
      const events: WideEventPayload[] = [
        event,
        { ...event, fields: {} },
        { ...event, stepName: 'attempt-2' },
        { ...event, warnings: ['slow transaction'] },
        { ...event, errorTag: 'TaskInterrupted' },
        { ...event, statusCode: 500 },
        { ...event, kind: 'http' },
      ]
      for (const mode of ['development', 'production'] as const) {
        const lines: string[] = []
        yield* Effect.gen(function* () {
          const sink = yield* WideEventSink
          for (const item of events) {
            yield* sink.emit(item)
          }
        }).pipe(
          Effect.provide(
            WideEventSink.layer({ mode, ndjsonPath, writeLine: (line) => lines.push(line) }),
          ),
        )
        assert.lengthOf(lines, mode === 'development' ? events.length - 1 : events.length)
        if (mode === 'development') {
          assert.match(stripVTControlCharacters(lines[1]!), /^! JOB cleanup\/attempt-2/)
        }
      }
      const contents = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
      assert.lengthOf(contents.trim().split('\n'), events.length)
      yield* Effect.promise(() => rm(dir, { recursive: true, force: true }))
    }),
  )

  it.effect('WideEventSink 开发态输出终端摘要并异步写入 dev.ndjson，生产态输出单行 OTLP JSON', () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'verluma-runtime-')))
      const ndjsonPath = join(tempDir, 'dev.ndjson')
      const devLines: string[] = []
      const prodLines: string[] = []

      const collector = createWideEventCollector({
        kind: 'job',
        traceId: 'trace-job-1',
        startedAtMs: 2_000,
        jobName: 'export-csv',
        stepName: 'generate',
      })
      collector.addField('secret', 'top-secret')
      const event = collector.finalize(2_150)

      yield* Effect.gen(function* () {
        const sink = yield* WideEventSink
        yield* sink.emit(event)
      }).pipe(
        Effect.provide(
          WideEventSink.layer({
            mode: 'development',
            color: false,
            ndjsonPath,
            writeLine: (line) => {
              devLines.push(line)
            },
          }),
        ),
      )

      yield* Effect.gen(function* () {
        const sink = yield* WideEventSink
        yield* sink.emit(event)
      }).pipe(
        Effect.provide(
          WideEventSink.layer({
            mode: 'production',
            writeLine: (line) => {
              prodLines.push(line)
            },
          }),
        ),
      )

      const fileContent = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
      yield* Effect.promise(() => rm(tempDir, { recursive: true, force: true }))

      assert.strictEqual(devLines.length, 1)
      assert.isTrue(devLines[0]?.includes('JOB export-csv/generate'))
      const ndjsonLine = JSON.parse(fileContent.trim()) as {
        traceId: string
        fields: Record<string, unknown>
      }
      assert.strictEqual(ndjsonLine.traceId, 'trace-job-1')
      assert.strictEqual(ndjsonLine.fields.secret, '[REDACTED]')

      assert.strictEqual(prodLines.length, 1)
      const prodParsed = JSON.parse(prodLines[0] ?? '{}') as {
        body: string
        severityText: string
      }
      assert.strictEqual(prodParsed.body, 'export-csv.generate')
      assert.strictEqual(prodParsed.severityText, 'INFO')
    }),
  )

  it.effect(
    'WideEventSink 同步快路径：生产态、ndjsonPath=null 与开发态批量落盘均提供 emitSync，且 Scope 退出自动刷盘',
    () =>
      Effect.gen(function* () {
        const prodLines: string[] = []
        const devSyncLines: string[] = []
        const devFileLines: string[] = []
        const tempDir = yield* Effect.promise(() =>
          mkdtemp(join(tmpdir(), 'verluma-runtime-batch-')),
        )
        const ndjsonPath = join(tempDir, 'dev.ndjson')
        const event = createWideEventCollector({
          kind: 'http',
          traceId: 'trace-sync-1',
          startedAtMs: 5_000,
          method: 'GET',
          path: '/healthz',
        }).finalize(5_012)

        const ready = { ...event, path: '/readyz', route: '/readyz', statusCode: 200 }

        const prodSink = yield* WideEventSink.pipe(
          Effect.provide(
            WideEventSink.layer({
              mode: 'production',
              writeLine: (line) => {
                prodLines.push(line)
              },
            }),
          ),
        )
        assert.isDefined(prodSink.emitSync)
        prodSink.emitSync(ready)
        assert.strictEqual(prodLines.length, 1)
        assert.isTrue(prodLines[0]?.includes('"traceId":"trace-sync-1"'))

        const devNoFileSink = yield* WideEventSink.pipe(
          Effect.provide(
            WideEventSink.layer({
              mode: 'development',
              color: false,
              ndjsonPath: null,
              writeLine: (line) => {
                devSyncLines.push(line)
              },
            }),
          ),
        )
        assert.isDefined(devNoFileSink.emitSync)
        devNoFileSink.emitSync(ready)
        devNoFileSink.emitSync(event)
        assert.strictEqual(devSyncLines.length, 1)
        assert.isTrue(devSyncLines[0]?.includes('GET /healthz'))

        yield* Effect.gen(function* () {
          const devFileSink = yield* WideEventSink
          assert.isDefined(devFileSink.emitSync)
          devFileSink.emitSync(ready)
          devFileSink.emitSync({ ...ready, statusCode: 503 })
          devFileSink.emitSync(
            createWideEventCollector({
              kind: 'http',
              traceId: 'trace-sync-2',
              startedAtMs: 5_020,
              method: 'POST',
              path: '/api/items',
            }).finalize(5_025),
          )
        }).pipe(
          Effect.provide(
            WideEventSink.layer({
              mode: 'development',
              color: false,
              ndjsonPath,
              // 拉长定时窗口，验证 Scope 释放 Finalizer 会立即将缓冲全部刷盘
              ndjsonFlushDelayMs: 60_000,
              writeLine: (line) => {
                devFileLines.push(line)
              },
            }),
          ),
        )

        const fileContent = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
        yield* Effect.promise(() => rm(tempDir, { recursive: true, force: true }))

        assert.strictEqual(devFileLines.length, 2)
        assert.include(devFileLines[0], '503')
        const records = fileContent
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { traceId: string })
        assert.deepStrictEqual(
          records.map((r) => r.traceId),
          ['trace-sync-1', 'trace-sync-1', 'trace-sync-2'],
        )
      }),
  )

  it.effect('WideEventSink 突发写入超过批刷阈值时按序无损落盘', () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'verluma-runtime-burst-')))
      const ndjsonPath = join(tempDir, 'dev.ndjson')
      const total = 600

      yield* Effect.gen(function* () {
        const sink = yield* WideEventSink
        for (let i = 0; i < total; i += 1) {
          sink.emitSync?.(
            createWideEventCollector({
              kind: 'http',
              traceId: `trace-burst-${i}`,
              startedAtMs: 6_000 + i,
              method: 'GET',
              path: '/api/burst',
            }).finalize(6_001 + i),
          )
        }
      }).pipe(
        Effect.provide(
          WideEventSink.layer({
            mode: 'development',
            color: false,
            ndjsonPath,
            ndjsonFlushDelayMs: 60_000,
            writeLine: () => undefined,
          }),
        ),
      )

      const fileContent = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
      yield* Effect.promise(() => rm(tempDir, { recursive: true, force: true }))

      const lines = fileContent.trim().split('\n')
      assert.strictEqual(lines.length, total)
      const first = JSON.parse(lines[0] ?? '{}') as { traceId: string }
      const last = JSON.parse(lines[total - 1] ?? '{}') as { traceId: string }
      assert.strictEqual(first.traceId, 'trace-burst-0')
      assert.strictEqual(last.traceId, `trace-burst-${total - 1}`)
    }),
  )

  it('redactCredentials 正确归一化 Error、URL、RegExp、Temporal、Set、Map 与 Headers', () => {
    const input = {
      err: new Error('boom'),
      url: new URL('https://example.com/path'),
      regex: /foo/gi,
      instant: Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000),
      tags: new Set(['a', 123n]),
      bag: new Map<string, unknown>([
        ['password', 'plain-pwd'],
        ['__proto__', { polluted: true }],
        ['count', 99n],
      ]),
      headers: new Headers({
        authorization: 'Bearer top-secret',
        'x-request-id': 'req-1',
      }),
    }

    const sanitized = redactCredentials(input)
    assert(Predicate.isObject(sanitized))
    assert.deepStrictEqual(sanitized.err, { name: 'Error', message: 'boom' })
    assert.strictEqual(sanitized.url, 'https://example.com/path')
    assert.strictEqual(sanitized.regex, '/foo/gi')
    assert.strictEqual(
      sanitized.instant,
      Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000).toString(),
    )
    assert.deepStrictEqual(sanitized.tags, ['a', '123'])
    assert.deepStrictEqual(sanitized.bag, { password: '[REDACTED]', count: '99' })
    assert.deepStrictEqual(sanitized.headers, {
      authorization: '[REDACTED]',
      'x-request-id': 'req-1',
    })
  })

  it.effect('WideEventSink 自动创建嵌套目录，且 emit 在 Scope 退出前即刷盘可读', () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(join(tmpdir(), 'verluma-runtime-nested-')),
      )
      const ndjsonPath = join(tempDir, 'nested', 'dir', 'dev.ndjson')
      let contentBeforeExit = ''

      yield* Effect.gen(function* () {
        const sink = yield* WideEventSink
        yield* sink.emit(
          createWideEventCollector({
            kind: 'system',
            traceId: 'trace-nested-1',
            startedAtMs: 8_000,
          }).finalize(8_010),
        )
        // 验证 emit 已完成异步刷盘，无需等待 Scope 释放即可读到完整行
        contentBeforeExit = yield* Effect.promise(() => readFile(ndjsonPath, 'utf8'))
      }).pipe(
        Effect.provide(
          WideEventSink.layer({
            mode: 'development',
            color: false,
            ndjsonPath,
            ndjsonFlushDelayMs: 60_000,
            writeLine: () => undefined,
          }),
        ),
      )

      yield* Effect.promise(() => rm(tempDir, { recursive: true, force: true }))
      const parsed = JSON.parse(contentBeforeExit.trim()) as { traceId: string; kind: string }
      assert.strictEqual(parsed.traceId, 'trace-nested-1')
      assert.strictEqual(parsed.kind, 'system')
    }),
  )
})
