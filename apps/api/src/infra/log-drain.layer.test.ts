import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { vi } from 'vitest'

import { logDrainLayerStub } from '#testing/stubs/index'

import {
  createHttpLogDrainAdapter,
  createStdoutLogDrainAdapter,
  type LogDrainAdapter,
  LogDrainService,
} from './log-drain.layer.ts'
import {
  type SecurityLogEvent,
  toAuditSecurityLogEvent,
  toLoginSecurityLogEvent,
} from './security-log-event.ts'

const source = { service: 'verluma-api', environment: 'test' }
const auditRow = {
  id: 'audit-1',
  createdAt: Temporal.Instant.from('2026-03-01T04:00:00.123456Z'),
  traceId: 'trace-1',
  actorId: 'user-1',
  actorName: '管理员',
  departmentId: 'department-1',
  action: 'role:update',
  resourceType: 'role',
  resourceId: 'role-1',
  ipAddress: '192.0.2.10',
  userAgent: '测试客户端\n第二行',
  beforeSnapshot: { name: '客服' },
  afterSnapshot: { name: '支持' },
}
const loginRow = {
  id: 'login-1',
  createdAt: '2026-03-01T12:00:00.123456+08:00',
  traceId: 'trace-2',
  userId: null,
  userName: null,
  username: 'demo',
  departmentId: null,
  eventType: 'login_failed',
  status: 'failed',
  failureReason: '凭证无效',
  ipAddress: null,
  userAgent: null,
} as const

const auditEvent = toAuditSecurityLogEvent(auditRow, source)
const loginEvent = toLoginSecurityLogEvent(loginRow, source)
const events = [auditEvent, loginEvent]
const url = 'https://logs.example.test/ingest'

describe('标准安全日志事件', () => {
  it.effect('转换审计日志并保留目标和变更前后快照', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(auditEvent, {
        schemaVersion: '1.0',
        category: 'audit',
        eventId: 'audit-1',
        occurredAt: '2026-03-01T04:00:00.123456Z',
        traceId: 'trace-1',
        actor: { id: 'user-1', name: '管理员', departmentId: 'department-1' },
        action: 'role:update',
        outcome: 'success',
        target: { type: 'role', id: 'role-1' },
        context: { ipAddress: '192.0.2.10', userAgent: '测试客户端\n第二行' },
        changes: { before: { name: '客服' }, after: { name: '支持' } },
        source,
      })
    }),
  )

  it.effect('保留批量审计的资源类型，并按是否存在快照输出变更', () =>
    Effect.sync(() => {
      const bulkRow = { ...auditRow, resourceId: null, beforeSnapshot: null, afterSnapshot: null }
      const bulkEvent = toAuditSecurityLogEvent(bulkRow, source)
      assert.deepStrictEqual(bulkEvent.target, { type: 'role', id: null })
      assert.notProperty(bulkEvent, 'changes')
      assert.deepStrictEqual(
        toAuditSecurityLogEvent({ ...bulkRow, afterSnapshot: {} }, source).changes,
        { before: null, after: {} },
      )
    }),
  )

  it.effect('将登录时间转为 UTC 并保留未知用户和登录失败原因', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(loginEvent, {
        schemaVersion: '1.0',
        category: 'login',
        eventId: 'login-1',
        occurredAt: '2026-03-01T04:00:00.123456Z',
        traceId: 'trace-2',
        actor: { id: null, name: null, username: 'demo', departmentId: null },
        action: 'login_failed',
        outcome: 'failed',
        context: { ipAddress: null, userAgent: null, failureReason: '凭证无效' },
        source,
      })

      const success = toLoginSecurityLogEvent(
        {
          ...loginRow,
          eventType: 'login_success',
          status: 'success',
          userId: 'user-1',
          userName: '管理员',
          failureReason: null,
        },
        source,
      )
      assert.strictEqual(success.outcome, 'success')
      assert.deepStrictEqual(success.actor, {
        id: 'user-1',
        name: '管理员',
        username: 'demo',
        departmentId: null,
      })
      assert.notProperty(success.context, 'failureReason')
    }),
  )
})

describe('日志外发适配器', () => {
  it.effect('仅接受有效 HTTP 或 HTTPS 地址', () =>
    Effect.sync(() => {
      assert.doesNotThrow(() => createHttpLogDrainAdapter({ url: 'http://localhost:8090/logs' }))
      assert.throws(() => createHttpLogDrainAdapter({ url: '/logs' }), '有效的 HTTP 或 HTTPS URL')
      assert.throws(
        () => createHttpLogDrainAdapter({ url: 'file:///tmp/logs' }),
        '有效的 HTTP 或 HTTPS URL',
      )
    }),
  )

  it.effect.each(['json', 'ndjson'] as const)('通过 HTTP 投递 %s 和鉴权头', (format) =>
    Effect.gen(function* () {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }))
      const adapter = createHttpLogDrainAdapter({
        url,
        format,
        bearerToken: 'test-token',
        headers: { 'X-Log-Key': 'test-header' },
        fetchImpl,
      })

      yield* adapter.deliver(events)

      assert.lengthOf(fetchImpl.mock.calls, 1)
      const [address, request] = fetchImpl.mock.calls[0] ?? []
      assert.strictEqual(address, url)
      assert.strictEqual(request?.method, 'POST')
      const headers = new Headers(request?.headers)
      assert.strictEqual(headers.get('Authorization'), 'Bearer test-token')
      assert.strictEqual(headers.get('X-Log-Key'), 'test-header')
      assert.strictEqual(
        headers.get('Content-Type'),
        format === 'ndjson' ? 'application/x-ndjson' : 'application/json',
      )
      if (format === 'ndjson') {
        assert.strictEqual(
          request?.body,
          `${JSON.stringify(auditEvent)}\n${JSON.stringify(loginEvent)}\n`,
        )
      } else {
        assert.strictEqual(request?.body, JSON.stringify({ events }))
      }
    }),
  )

  it.effect('HTTP 非 2xx 错误仅包含状态码', () =>
    Effect.gen(function* () {
      const bearerToken = 'bearer-secret'
      const headerSecret = 'header-secret'
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(headerSecret, { status: 403, statusText: bearerToken }))
      const adapter = createHttpLogDrainAdapter({
        url,
        bearerToken,
        headers: { 'X-Log-Key': headerSecret },
        fetchImpl,
      })

      const error = yield* Effect.flip(adapter.deliver(events))

      assert.instanceOf(error, Error)
      assert.propertyVal(error, 'message', '日志外发收到 HTTP 403')
    }),
  )

  it.effect('HTTP 请求异常不携带底层错误中的凭证', () =>
    Effect.gen(function* () {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error('bearer-secret header-secret'))
      const adapter = createHttpLogDrainAdapter({
        url,
        bearerToken: 'bearer-secret',
        headers: { 'X-Log-Key': 'header-secret' },
        fetchImpl,
      })

      const error = yield* Effect.flip(adapter.deliver(events))

      assert.propertyVal(error, 'message', '日志外发 HTTP 请求失败')
      assert.notProperty(error, 'cause')
    }),
  )

  it.effect('超时会取消实际传给 fetch 的请求信号', () =>
    Effect.gen(function* () {
      const fetchImpl = vi.fn<typeof fetch>(
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            const signal = init?.signal
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )
      const adapter = createHttpLogDrainAdapter({ url, fetchImpl, timeoutMs: 10 })

      const error = yield* Effect.flip(adapter.deliver(events))

      assert.propertyVal(error, 'message', '日志外发 HTTP 请求超时')
      assert.isTrue(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted)
    }),
  )

  it.effect('标准输出为每个事件写入一行 JSON', () =>
    Effect.gen(function* () {
      const writeLine = vi.fn<(line: string) => void>()
      const adapter = createStdoutLogDrainAdapter({ name: 'collector', writeLine })

      yield* adapter.deliver(events)

      assert.strictEqual(adapter.name, 'collector')
      assert.deepStrictEqual(writeLine.mock.calls, [
        [JSON.stringify(auditEvent)],
        [JSON.stringify(loginEvent)],
      ])
      assert.notInclude(writeLine.mock.calls[0]?.[0] ?? '', '\n')
    }),
  )
})

describe('日志外发服务', () => {
  it.effect('最多并发投递给四个适配器，并隔离适配器失败和同步异常', () =>
    Effect.gen(function* () {
      const firstWaveStarted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const received = new Map<number, readonly SecurityLogEvent[]>()
      let started = 0
      let active = 0
      let peak = 0
      const adapters = Array.from({ length: 6 }, (_, index): LogDrainAdapter => ({
        name: `adapter-${index}`,
        deliver: (batch) => {
          if (index === 4) {
            throw new Error('同步适配器异常')
          }

          return Effect.gen(function* () {
            active += 1
            started += 1
            peak = Math.max(peak, active)
            if (started === 4) {
              yield* Deferred.succeed(firstWaveStarted, undefined)
            }
            yield* Deferred.await(release)
            active -= 1
            if (index === 0) {
              return yield* Effect.fail(new Error('适配器投递失败'))
            }
            received.set(index, batch)
          })
        },
      }))
      const service = yield* LogDrainService.pipe(
        Effect.provide(LogDrainService.layerLive({ adapters, source })),
      )

      assert.isTrue(service.enabled)
      assert.strictEqual(service.source, source)
      yield* service.emitBatch([])
      assert.strictEqual(started, 0)
      const delivery = yield* Effect.forkChild(service.emit(auditEvent))
      yield* Deferred.await(firstWaveStarted)
      assert.strictEqual(active, 4)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(delivery)

      assert.strictEqual(peak, 4)
      assert.deepStrictEqual(received, new Map([1, 2, 3, 5].map((id) => [id, [auditEvent]])))
    }),
  )

  it.effect('空适配器和显式关闭均直接返回空操作', () =>
    Effect.gen(function* () {
      const layers = [
        LogDrainService.layerLive({ adapters: [], source }),
        LogDrainService.layerNoop(source),
      ]
      for (const layer of layers) {
        const service = yield* LogDrainService.pipe(Effect.provide(layer))
        assert.isFalse(service.enabled)
        assert.strictEqual(service.source, source)
        assert.strictEqual(service.emit(auditEvent), Effect.void)
        assert.strictEqual(service.emitBatch(events), Effect.void)
      }
    }),
  )

  it.effect('测试桩按发出顺序捕获单个事件和批次', () =>
    Effect.gen(function* () {
      const captured: SecurityLogEvent[] = []
      const service = yield* LogDrainService.pipe(
        Effect.provide(logDrainLayerStub(captured, source)),
      )
      assert.isTrue(service.enabled)
      assert.strictEqual(service.source, source)

      const delivery = service.emit(loginEvent)
      assert.isEmpty(captured)
      yield* delivery
      yield* service.emitBatch(events)
      yield* service.emitBatch([])

      assert.deepStrictEqual(captured, [loginEvent, auditEvent, loginEvent])
    }),
  )
})
