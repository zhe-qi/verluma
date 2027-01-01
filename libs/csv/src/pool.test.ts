import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { Worker } from 'node:worker_threads'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { createCsvPool, type CsvOptions, type CsvPool } from './index.ts'

const config = { size: 1, maxQueue: 1, queueTimeoutMs: 1000, shutdownTimeoutMs: 50 }
const workers = new Set<Worker>()
const pools: CsvPool[] = []

function track(worker: Worker) {
  if (worker.threadName === 'verluma-csv') {
    workers.add(worker)
  }
}

beforeEach(() => {
  process.on('worker', track)
})
afterEach(async () => {
  process.off('worker', track)
  await Promise.all(pools.splice(0).map((pool) => pool.close()))
  const active = [...workers].filter((worker) => worker.threadId !== -1)
  workers.clear()
  assert.equal(active.length, 0)
})

async function open(settings = config) {
  const pool = await createCsvPool(settings)
  pools.push(pool)
  return pool
}

function policy(signal = new AbortController().signal, timeoutMs = 5000): CsvOptions {
  return {
    signal,
    timeoutMs,
    limits: {
      maxBytes: 65536,
      maxColumns: 8,
      maxCells: 4000,
      maxRecordBytes: 1024,
      maxFieldBytes: 512,
    },
    batch: { targetBytes: 512, maxRows: 3, maxInFlightBytes: 2048 },
  }
}

async function* file() {
  yield Buffer.from('标题\r\n数据\r\n')
}

function reader(pool: CsvPool, options = policy(), source: AsyncIterable<Uint8Array> = file()) {
  return pool.readCsv(source, options)[Symbol.asyncIterator]()
}

function blocked<T>() {
  const started = Promise.withResolvers<void>()
  let closed = 0
  const source: AsyncIterable<T> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          started.resolve()
          return Promise.withResolvers<IteratorResult<T>>().promise
        },
        async return() {
          ++closed
          return { done: true, value: undefined }
        },
      }
    },
  }
  return { source, started: started.promise, closed: () => closed }
}

it.each([
  { size: 0 },
  { maxQueue: -1 },
  { size: 1.5 },
  { queueTimeoutMs: 0 },
  { shutdownTimeoutMs: 2 ** 31 },
])('拒绝无效池配置 %j', async (settings) => {
  await expect(open({ ...config, ...settings })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  expect(workers.size).toBe(0)
})

it('首次拉取才占用名额，未启动就退出、预取消和排队已满均不读取源', async () => {
  const pool = await open({ ...config, maxQueue: 0 })
  const never = blocked<Uint8Array>()
  const unused = reader(pool, policy(), never.source)
  await unused.return?.()
  expect((await unused.next()).done).toBe(true)
  await expect(
    reader(pool, policy(AbortSignal.abort('私密信息')), never.source).next(),
  ).rejects.toMatchObject({ code: 'CANCELLED' })
  const active = reader(pool)
  await active.next()
  await expect(reader(pool, policy(), never.source).next()).rejects.toMatchObject({
    code: 'QUEUE_FULL',
  })
  expect(never.closed()).toBe(0)
  await active.return?.()
})

it('排队取消立即释放队列，等待时冻结限额，超出剩余任务时间报告排队超时', async () => {
  const pool = await open()
  const active = reader(pool)
  await active.next()
  const ctrl = new AbortController()
  const dropped = reader(pool, policy(ctrl.signal)).next()
  ctrl.abort()
  const timeout = reader(pool, policy(undefined, 35)).next()
  await expect(dropped).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(timeout).rejects.toMatchObject({ code: 'QUEUE_TIMEOUT' })
  const options = policy()
  const next = reader(pool, options)
  const waiting = next.next()
  options.limits.maxBytes = 1
  await expect(reader(pool).next()).rejects.toMatchObject({ code: 'QUEUE_FULL' })
  await active.return?.()
  expect((await waiting).value).toEqual({ kind: 'header', fields: ['标题'] })
  await next.return?.()
  expect(getEventListeners(ctrl.signal, 'abort')).toHaveLength(0)
})

it('等待源时拒绝并发拉取，return 可立即中断唯一的 next 并关闭源', async () => {
  const pool = await open()
  const input = blocked<Uint8Array>()
  const iterator = reader(pool, policy(), input.source)
  const pending = iterator.next()
  await input.started
  await expect(iterator.next()).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
  await Promise.all([
    expect(pending).rejects.toMatchObject({ code: 'CANCELLED' }),
    iterator.return?.(),
  ])
  expect(input.closed()).toBe(1)
  expect((await iterator.next()).done).toBe(true)
  expect([...workers].map((worker) => worker.threadId)).toEqual([-1])
})

it('写入方按下游拉取读源，源阻塞时取消并等待退出，再建立新线程', async () => {
  const pool = await open()
  const ctrl = new AbortController()
  const input = blocked<readonly string[]>()
  const writer = pool.writeCsv(['标题'], input.source, policy(ctrl.signal))[Symbol.asyncIterator]()
  expect((await writer.next()).done).toBe(false)
  const pending = writer.next()
  await input.started
  ctrl.abort(new Error('SYNTHETIC_MARKER_CANCEL'))
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(input.closed()).toBe(1)
  expect([...workers].map((worker) => worker.threadId)).toEqual([-1])
  await expect(Array.fromAsync(pool.readCsv(file(), policy()))).resolves.toHaveLength(2)
  expect(workers.size).toBe(2)
})

it('运行超时主动终止等待输入的线程及源', async () => {
  const pool = await open()
  const input = blocked<Uint8Array>()
  await expect(reader(pool, policy(undefined, 500), input.source).next()).rejects.toMatchObject({
    code: 'TIMEOUT',
  })
  expect(input.closed()).toBe(1)
})

it('下游停在 yield 时到期也会释放名额，迟到的拉取只结算一次', async () => {
  const pool = await open({ ...config, queueTimeoutMs: 3000 })
  const old = reader(pool, policy(undefined, 500))
  await old.next()
  const next = reader(pool)
  expect((await next.next()).value).toMatchObject({ kind: 'header' })
  await expect(old.next()).rejects.toMatchObject({ code: 'TIMEOUT' })
  expect((await old.next()).done).toBe(true)
  await next.return?.()
})

it('真实线程崩溃终止当前拉取，随后按需重建且不重放失败任务', async () => {
  const pool = await open()
  const input = blocked<Uint8Array>()
  const current = reader(pool, policy(), input.source).next()
  await input.started
  const [worker] = workers
  expect(worker).toBeDefined()
  await Promise.all([
    expect(current).rejects.toMatchObject({ code: 'PROCESS_CRASHED' }),
    worker?.terminate(),
  ])
  expect(input.closed()).toBe(1)
  await expect(Array.fromAsync(pool.readCsv(file(), policy()))).resolves.toHaveLength(2)
  expect(workers.size).toBe(2)
})

it('限时停机取消排队及悬挂任务、拒绝新任务、等待真实线程全部退出', async () => {
  const pool = await open({ ...config, size: 2 })
  const inUse = reader(pool)
  const second = reader(pool)
  await Promise.all([inUse.next(), second.next()])
  expect(workers.size).toBe(2)
  const queued = reader(pool).next()
  const shutdown = pool.close()
  expect(shutdown).toBe(pool.close())
  await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(reader(pool).next()).rejects.toMatchObject({ code: 'POOL_CLOSED' })
  await shutdown
  await expect(inUse.next()).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(second.next()).rejects.toMatchObject({ code: 'CANCELLED' })
  expect([...workers].map((worker) => worker.threadId)).toEqual([-1, -1])
})

it('正常完成复用线程，停机宽限期允许在途流读完', async () => {
  const pool = await open({ ...config, shutdownTimeoutMs: 1000 })
  const files = Array.from({ length: 12 }, () => file())
  const options = policy()
  await files.reduce(async (previous, source) => {
    await previous
    expect(await Array.fromAsync(pool.readCsv(source, options))).toHaveLength(2)
  }, Promise.resolve())
  expect(getEventListeners(options.signal, 'abort')).toHaveLength(0)
  expect(workers.size).toBe(1)
  const active = reader(pool)
  await active.next()
  const closing = pool.close()
  await delay(2)
  expect((await active.next()).value).toMatchObject({ kind: 'rows' })
  expect((await active.next()).done).toBe(true)
  await closing
})

it('Worker 确认的文件错误不会被无响应的源清理覆盖为超时', async () => {
  const pool = await open()
  let returns = 0
  const input: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: false, value: Buffer.from('bad"SYNTHETIC_PRIVATE\n') }
        },
        return() {
          ++returns
          return Promise.withResolvers<IteratorResult<Uint8Array>>().promise
        },
      }
    },
  }
  await expect(reader(pool, policy(undefined, 500), input).next()).rejects.toMatchObject({
    code: 'FILE_INVALID',
    reason: 'BARE_QUOTE',
  })
  expect(returns).toBe(1)
})

it('并发上限按线程计，排队时不预取后续源，各任务结果互相隔离', async () => {
  const pool = await open({ ...config, size: 2, maxQueue: 14, queueTimeoutMs: 3000 })
  const release = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  let opened = 0
  async function* source(index: number) {
    opened++
    peak = Math.max(peak, ++active)
    if (active === 2) {
      ready.resolve()
    }
    try {
      await release.promise
      yield Buffer.from('标题\r\n' + index + '\r\n')
    } finally {
      active--
    }
  }
  const jobs = Array.from({ length: 16 }, (_, index) =>
    Array.fromAsync(pool.readCsv(source(index), policy())),
  )
  await ready.promise
  expect(opened).toBe(2)
  release.resolve()
  const results = await Promise.all(jobs)
  expect(peak).toBe(2)
  expect(active).toBe(0)
  expect(workers.size).toBe(2)
  results.forEach((events, index) => {
    expect(events[1]).toEqual({
      kind: 'rows',
      rows: [{ ordinal: 1, line: 2, fields: [String(index)] }],
    })
  })
})

it('正在排队的 Readable 提前失败时不暴露异常，也不读取数据', async () => {
  const pool = await open()
  const active = reader(pool)
  await active.next()
  let pulls = 0
  const source = new Readable({
    read() {
      pulls++
    },
  })
  const pending = reader(pool, policy(), source).next()
  source.destroy(new Error('PRIVATE_QUEUE_FAILURE'))
  await expect(pending).rejects.toMatchObject({ code: 'SOURCE_ERROR' })
  expect(pulls).toBe(0)
  await active.return?.()
})

it.each([true, false])('关闭事件禁用且异步销毁（失败 %s）时解除源监听', async (fail) => {
  const pool = await open()
  const source = new Readable({
    objectMode: true,
    emitClose: false,
    read() {},
    destroy(_err, callback) {
      setTimeout(() => callback(fail ? new Error('SYNTHETIC_DESTROY') : null), 3)
    },
  })
  const writer = pool.writeCsv(['a'], source, policy())[Symbol.asyncIterator]()
  await writer.next()
  await writer.return?.()
  await delay(35)
  expect(source.listenerCount('error')).toBe(0)
  expect(source.listenerCount('close')).toBe(0)
})

it('排队源销毁时同步重入也立即拒绝新任务并复用同一关闭承诺', async () => {
  const pool = await open({ ...config, queueTimeoutMs: 200 })
  const active = reader(pool)
  await active.next()
  let nested: Promise<unknown> | undefined
  let second: Promise<void> | undefined
  const source = new Readable({
    read() {},
    destroy(_err, callback) {
      nested = reader(pool)
        .next()
        .catch((error: unknown) => error)
      second = pool.close()
      callback(null)
    },
  })
  const queued = reader(pool, policy(), source).next()
  const shutdown = pool.close()
  await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' })
  await shutdown
  expect(await nested).toMatchObject({ code: 'POOL_CLOSED' })
  expect(second).toBe(shutdown)
})

it('已取消出队但仍在限时清理的源也归停机等待', async () => {
  const pool = await open({ ...config, shutdownTimeoutMs: 0 })
  const active = reader(pool)
  await active.next()
  const controller = new AbortController()
  const source = new Readable({
    read() {},
    destroy(_err, callback) {
      setTimeout(() => callback(null), 60)
    },
  })
  const result = reader(pool, policy(controller.signal), source)
    .next()
    .catch((error: unknown) => error)
  controller.abort()
  await pool.close()
  const closedAtShutdown = source.closed
  expect(await result).toMatchObject({ code: 'CANCELLED' })
  expect(closedAtShutdown).toBe(true)
})

it('按需保留表头、跨行、空行和末行的原件行号与 UTF-8 字节边界，普通导入仍跳过空行', async () => {
  const pool = await open()
  const bytes = Buffer.from('\uFEFF"甲\r\n乙",b\r\n"1""2\r3",4\r\r\n尾')
  async function* split() {
    for (const b of bytes) {
      yield Uint8Array.of(b)
    }
  }
  const plain = await Array.fromAsync(pool.readCsv(split(), policy()))
  expect(plain).toEqual([
    { kind: 'header', fields: ['甲\r\n乙', 'b'] },
    { kind: 'rows', rows: [{ ordinal: 1, line: 3, fields: ['1"2\r3', '4'] }] },
    { kind: 'rows', rows: [{ ordinal: 2, line: 6, fields: ['尾'] }] },
  ])
  const events = await Array.fromAsync(
    pool.readCsv(split(), { ...policy(), sourcePositions: true }),
  )
  expect(events).toMatchObject([
    { kind: 'header', source: { firstLine: 1, lastLine: 2, fromByte: 0, toByte: 15 } },
    { rows: [{ source: { firstLine: 3, lastLine: 4, fromByte: 17, toByte: 27 } }] },
    { rows: [{ fields: [''], source: { firstLine: 5, lastLine: 5, fromByte: 28, toByte: 28 } }] },
    { rows: [{ source: { firstLine: 6, lastLine: 6, fromByte: 30, toByte: 33 } }] },
  ])
})

it.each([
  [{ maxRows: 1 }, 'MAX_ROWS'],
  [{ maxCells: 2 }, 'MAX_CELLS'],
] as const)('定位模式的空行也受 %s 限制', async (limits, reason) => {
  const pool = await open()
  const options = policy()
  async function* source() {
    yield Buffer.from('A\r\n\r\n\r\n')
  }
  const events = pool.readCsv(source(), {
    ...options,
    sourcePositions: true,
    limits: { ...options.limits, ...limits },
  })
  await expect(Array.fromAsync(events)).rejects.toMatchObject({
    code: 'LIMIT_EXCEEDED',
    reason,
    line: 3,
  })
})
