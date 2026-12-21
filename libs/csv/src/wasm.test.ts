import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'

import { expect, test } from 'vitest'

import { decodeFrame, encodeFrame } from './frame.ts'
import { version, wasmRuntime, type Policy } from './protocol.ts'
import { instantiate, WasmTask } from './wasm.ts'

const dist = resolve(import.meta.dirname, '../dist')
const compiled = await wasmRuntime.compile(await readFile(resolve(dist, 'csv.wasm')))
const policy: Policy = {
  limits: { maxBytes: 4096, maxColumns: 8, maxCells: 128, maxRecordBytes: 256, maxFieldBytes: 256 },
  batch: { maxRows: 16, targetBytes: 32, maxInFlightBytes: 512 },
}
const pull = { op: 'pull', target: policy.batch.targetBytes, rows: policy.batch.maxRows } as const

test('小端帧不剥离字段首字符，拒绝缺失、溢出、尾随和非法编码', () => {
  const fields = ['\uFEFF中', '', 'a']
  const frame = Buffer.alloc(4 + 8 + 4 * fields.length + 7)
  expect(encodeFrame([fields], frame.length, policy, () => frame)).toBe(frame.length)
  expect(frame.readUInt32LE(4)).toBe(0)
  frame.writeUInt32LE(3, 4)
  const decode = (buf: Buffer) => decodeFrame(buf, 7, policy, pull.rows, pull.target)
  expect(decode(frame)).toEqual({ kind: 'rows', rows: [{ ordinal: 7, line: 3, fields }] })
  for (let end = 0; end < frame.length; end++) {
    expect(() => decode(frame.subarray(0, end))).toThrow('PROTOCOL_ERROR')
  }
  for (const offset of [0, 8, 12]) {
    const malformed = Buffer.from(frame)
    malformed.writeUInt32LE(0xffffffff, offset)
    expect(() => decode(malformed)).toThrow('PROTOCOL_ERROR')
  }
  expect(() => decode(Buffer.concat([frame, Buffer.of(0)]))).toThrow('PROTOCOL_ERROR')
  frame[16] = 0xff
  expect(() => decode(frame)).toThrow('PROTOCOL_ERROR')
})

test('过宽帧在申请内存前拒绝', () => {
  const field = '表'.repeat(64)
  let reserved = false
  expect(() =>
    encodeFrame([[field, field, field]], 24 + 3 * Buffer.byteLength(field), policy, () => {
      reserved = true
      return Buffer.alloc(0)
    }),
  ).toThrow('PROTOCOL_ERROR')
  expect(reserved).toBe(false)
})

test('声明长度不能截断 UTF-8、掩盖超限字段或留下尾随字节', () => {
  const reserve = (length: number) => Buffer.alloc(length)
  for (const [value, length] of [
    ['中文', 19],
    ['中文', 23],
    ['🌏', 19],
    ['\ud800', 19],
    ['文'.repeat(86), 274],
    ['a', NaN],
  ] as const) {
    expect(() => encodeFrame([[value]], length, policy, reserve)).toThrow('PROTOCOL_ERROR')
  }
})

test('向量内各偏移的分隔符、引号、CRLF 和控制字符均按原始字节定位', () => {
  const core = instantiate(compiled)
  const read = (data: Uint8Array) => {
    expect(core.start(0, 4096, 8, 8, 64, 512, 512, 1024, 8)).toBe(0)
    const offset = core.reserve(data.length)
    new Uint8Array(core.memory.buffer, offset, data.length).set(data)
    const status = core.push(0, data.length, 1024, 8)
    if (status >= 100) {
      const result = [status, core.line(), core.column()]
      core.abort()
      return result
    }
    expect(status).toBe(1)
    const frame = Buffer.from(core.memory.buffer, core.output(), core.length())
    const event = decodeFrame(frame, 0, policy, 1, 512)
    core.abort()
    return event
  }
  for (let i = 0; i < 32; i++) {
    const first = 'a'.repeat(65 + i)
    const end = '中'.repeat(10)
    const second = first + '"\r\n' + end
    expect(read(Buffer.from(first + ',"' + first + '""\r\n' + end + '"\r\n'))).toEqual({
      kind: 'header',
      fields: [first, second],
    })
    expect(read(Buffer.from(first + '"' + end + '\n'))).toEqual([104, 1, 1])
    expect(read(Buffer.from('x,"' + first + '\r\n\0' + end + '"\n'))).toEqual([103, 2, 2])
    const broken = Buffer.concat([
      Buffer.from('x,"a\r\n' + first),
      Buffer.of(0xf0, 0x9f),
      Buffer.from('"\n'),
    ])
    expect(read(broken)).toEqual([101, 2, 2])
  }
})

test('UTF-8 校验拒绝跨向量边界的过长编码、代理项、非法码点及截断', () => {
  const core = instantiate(compiled)
  for (const position of [15, 16, 61, 62, 63, 64, 127, 128]) {
    for (const broken of [
      [0xc0, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf0, 0x9f],
    ]) {
      const field = Buffer.concat([Buffer.alloc(position, 97), Buffer.from(broken)])
      const length = 16 + field.length
      expect(core.start(1, 4096, 8, 8, 64, 512, 512, 1024, 8)).toBe(0)
      const start = core.reserve(length)
      const frame = Buffer.from(core.memory.buffer, start, length)
      frame.writeUInt32LE(1, 0)
      frame.writeUInt32LE(0, 4)
      frame.writeUInt32LE(1, 8)
      frame.writeUInt32LE(field.length, 12)
      field.copy(frame, 16)
      expect(core.push(0, length, 512, 8)).toBe(101)
      expect([core.line(), core.column()]).toEqual([1, 1])
      core.abort()
    }
  }
})

test('真实 WASM 遇到大记录后先交付前批，再在相同块上恢复消费', () => {
  const core = instantiate(compiled)
  const task = new WasmTask(core, 'read', policy)
  const large = '界'.repeat(60)
  const raw = new TextEncoder().encode('h\n1\n' + large + '\r\nz')
  try {
    expect(task.run({ op: 'push', bytes: raw })).toEqual({ kind: 'ack' })
    expect(raw.every((value) => value === 0)).toBe(true)
    expect(task.run(pull)).toMatchObject({ kind: 'event', ordinal: 0 })
    expect(task.run(pull)).toMatchObject({ kind: 'event', ordinal: 1 })
    expect(task.run(pull)).toMatchObject({
      kind: 'event',
      ordinal: 2,
      event: { rows: [{ line: 3, fields: [large] }] },
    })
    expect(core.consumed()).toBe(1)
    expect(task.run(pull)).toEqual({ kind: 'need' })
    task.run({ op: 'finish' })
    expect(task.run(pull)).toMatchObject({
      kind: 'event',
      ordinal: 3,
      event: { rows: [{ line: 4, fields: ['z'] }] },
    })
    expect(task.run(pull)).toEqual({ kind: 'done' })
  } finally {
    task.close()
  }
})

test('真实内存增长后重建视图，转移输出独立于已擦除的线性内存', () => {
  const core = instantiate(compiled)
  const before = core.memory.buffer
  const cap = 4 * 1024 * 1024
  const task = new WasmTask(core, 'write', {
    limits: {
      ...policy.limits,
      maxBytes: cap,
      maxFieldBytes: cap - 1024,
      maxRecordBytes: cap - 1024,
    },
    batch: { ...policy.batch, maxInFlightBytes: cap },
  })
  // 令 65536 处正好落在 UTF-16 代理对中间。
  const field = 'a'.repeat(65535) + '🌏' + '测'.repeat(700000)
  task.run({
    op: 'push',
    fields: [[field]],
    ordinal: 0,
    frameLength: 16 + Buffer.byteLength(field),
  })
  const data = task.run(pull)
  expect(before.byteLength).toBe(0)
  expect(task.run(pull)).toEqual({ kind: 'need' })
  task.run({ op: 'finish' })
  expect(task.run(pull)).toEqual({ kind: 'done' })
  task.close()
  expect(Buffer.from(core.memory.buffer).equals(Buffer.alloc(core.memory.buffer.byteLength))).toBe(
    true,
  )
  assert(data.kind === 'bytes')
  expect(data.bytes.byteLength).toBe(data.bytes.buffer.byteLength)
  expect(Buffer.from(data.bytes.buffer).equals(Buffer.from('\uFEFF' + field + '\r\n'))).toBe(true)
})

function startWorker(module = compiled) {
  return new Worker(resolve(dist, 'csv-worker.mjs'), {
    workerData: { module },
    execArgv: [],
    env: {},
  })
}

async function send(worker: Worker, request?: unknown) {
  const reply = once(worker, 'message')
  if (request !== undefined) {
    worker.postMessage(request)
  }
  return (await reply)[0]
}

test('真实 Worker 拒绝缺少 ABI 导出的有效 WASM 模块', async () => {
  const emptyModule = await wasmRuntime.compile(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
  await using worker = startWorker(emptyModule)
  expect(await send(worker)).toEqual({ v: version, kind: 'error', reason: 'PROTOCOL_ERROR' })
})

const meta = { v: version, mode: 'read', id: 1 }
const marker = 'SYNTHETIC_CSV_SECRET_9834'

test.each([undefined, 18, 20, 513])('真实写线程拒绝不正确的帧长 %s', async (frameLength) => {
  await using worker = startWorker()
  const write = { ...meta, mode: 'write' }
  await send(worker)
  await send(worker, { ...write, seq: 1, op: 'start', policy })
  expect(
    await send(worker, {
      ...write,
      seq: 2,
      op: 'push',
      fields: [['中']],
      ordinal: 0,
      frameLength,
    }),
  ).toEqual({ ...write, seq: 2, kind: 'error', reason: 'PROTOCOL_ERROR' })
})

test.each([
  { seq: 2, op: 'push', fields: [[marker]], ordinal: 0 },
  { seq: 3, op: 'finish' },
  { seq: 2, op: 'pull', target: 0, rows: 3 },
  { seq: 2, op: 'start', policy },
  { seq: 2, op: 'finish', v: version + 1 },
  { seq: 2, op: marker },
])('真实 Worker 拒绝非法消息 %#，只回传允许的元数据', async (bad) => {
  await using worker = startWorker()
  expect(await send(worker)).toEqual({ v: version, kind: 'ready' })
  expect(await send(worker, { ...meta, seq: 1, op: 'start', policy })).toMatchObject({
    kind: 'ack',
  })
  const error = await send(worker, { ...meta, ...bad })
  expect(error).toEqual({
    ...('v' in bad ? { v: version } : { ...meta, seq: bad.seq }),
    kind: 'error',
    reason: 'PROTOCOL_ERROR',
  })
})

test('真实 Worker 只传输解析错误码及位置', async () => {
  await using worker = startWorker()
  await send(worker)
  await send(worker, { ...meta, seq: 1, op: 'start', policy })
  await send(worker, {
    ...meta,
    seq: 2,
    op: 'push',
    bytes: new TextEncoder().encode('h\n' + marker + '"'),
  })
  expect(await send(worker, { ...meta, seq: 3, ...pull })).toMatchObject({
    kind: 'event',
    ordinal: 0,
  })
  expect(await send(worker, { ...meta, seq: 4, ...pull })).toEqual({
    ...meta,
    seq: 4,
    kind: 'error',
    reason: 'BARE_QUOTE',
    line: 2,
    column: 1,
  })
})
