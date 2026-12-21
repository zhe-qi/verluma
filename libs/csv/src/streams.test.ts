import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  createCsvPool,
  CsvError,
  type CsvCell,
  type CsvOptions,
  type CsvPool,
  type CsvRow,
} from './index.ts'
import { BatchSize } from './streams.ts'

let pool: CsvPool
beforeAll(async () => {
  pool = await createCsvPool({
    size: 2,
    maxQueue: 4,
    queueTimeoutMs: 2000,
    shutdownTimeoutMs: 1000,
  })
})
afterAll(async () => pool.close())

function config(overrides: Partial<CsvOptions['limits']> = {}): CsvOptions {
  return {
    signal: new AbortController().signal,
    timeoutMs: 3000,
    limits: {
      maxBytes: 4096,
      maxRecordBytes: 1024,
      maxFieldBytes: 512,
      maxColumns: 24,
      maxCells: 2048,
      ...overrides,
    },
    batch: { maxRows: 3, targetBytes: 64, maxInFlightBytes: 1200 },
  }
}

async function* values<T>(...items: T[]) {
  yield* items
}

async function decode(source: AsyncIterable<Uint8Array>, options = config()) {
  const result: { header?: readonly string[]; rows: CsvRow[] } = { rows: [] }
  for await (const event of pool.readCsv(source, options)) {
    if (event.kind === 'header') {
      assert.equal(result.header, undefined)
      result.header = event.fields
    } else {
      assert.ok(event.rows.length <= options.batch.maxRows)
      result.rows.push(...event.rows)
    }
  }
  return result
}

async function encode(headers: string[], data: CsvCell[][], options = config()) {
  let result = ''
  for await (const chunk of pool.writeCsv(headers, values(...data), options)) {
    expect(chunk.buffer.byteLength).toBe(chunk.byteLength)
    result += Buffer.from(chunk).toString('utf8')
  }
  return result
}

test.each([
  ['"a\nb",c\n1,2', ['a\nb', 'c'], [[3, '1', '2']]],
  [
    'a,b\r\n"x\r\ny",1\r\nz,2',
    ['a', 'b'],
    [
      [2, 'x\r\ny', '1'],
      [4, 'z', '2'],
    ],
  ],
  [
    '\uFEFF\r\n\n"头🌏","字"\r1,"a""b"\r\n\r ,\n\t\n""\n,,\r\n尾',
    ['头🌏', '字'],
    [
      [4, '1', 'a"b'],
      [6, ' ', ''],
      [7, '\t'],
      [8, ''],
      [9, '', '', ''],
      [10, '尾'],
    ],
  ],
  ['\uFEFF标题\n', ['标题'], []],
  [
    '\uFEEEx\r\n"\r\n"\r\n"\n\r"\n末',
    ['\uFEEEx'],
    [
      [2, '\r\n'],
      [4, '\n\r'],
      [7, '末'],
    ],
  ],
] as const)('在全部字节边界切开并插入空块 %s', async (text, header, expected) => {
  const bytes = Buffer.from(text)
  const data = {
    header,
    rows: expected.map(([line, ...fields], index) => ({ ordinal: index + 1, line, fields })),
  }
  const original = Buffer.from(bytes)
  for (let split = 0; split <= bytes.length; split++) {
    expect(
      // oxlint-disable-next-line no-await-in-loop -- 覆盖每个独立分割点并复用同一池
      await decode(values(bytes.subarray(0, split), Buffer.alloc(0), bytes.subarray(split))),
    ).toEqual(data)
  }
  expect(await decode(values(...Array.from(bytes, (b) => Buffer.of(b))))).toEqual(data)
  expect(bytes).toEqual(original)
})

test.each([
  [Buffer.from('\uFEFF\uFEFFa'), 'DUPLICATE_BOM', 1],
  [Buffer.from('\r\n\n'), 'EMPTY_FILE', 1],
  [Buffer.from('""\n'), 'EMPTY_HEADER', 1],
  [Buffer.from('\nx,x'), 'DUPLICATE_HEADER', 2],
  [Buffer.from('a\r\nb"'), 'BARE_QUOTE', 2],
  [Buffer.from('a\r"x" '), 'AFTER_QUOTE', 2],
  [Buffer.from('a\n"x\r\n'), 'UNCLOSED_QUOTE', 3],
  [Buffer.from('h\n\u0000'), 'CONTROL_CHARACTER', 2],
  [Buffer.from('h\n"\u001f"'), 'CONTROL_CHARACTER', 2],
  [Buffer.of(97, 10, 0xf0, 0x9f), 'INVALID_UTF8', 2],
  [Buffer.of(97, 10, 0xc0, 0xaf), 'INVALID_UTF8', 2],
  [Buffer.of(0xef, 0xbb), 'INVALID_UTF8', 1],
] as const)('非法输入的分割点不改变诊断 %#', async (bytes, reason, line) => {
  for (let split = 0; split <= bytes.length; split++) {
    // oxlint-disable-next-line no-await-in-loop -- 每个失败任务必须单独回收后再运行
    await expect(
      decode(values(bytes.subarray(0, split), bytes.subarray(split))),
    ).rejects.toMatchObject({ code: 'FILE_INVALID', reason, line })
  }
})

test('精确输出、跨批中和、保留已有单引号和单列空串', async () => {
  const fields = [
    '=x',
    ' +x',
    '-x',
    '@x',
    '　＝x',
    '＋',
    '－',
    '＠',
    '\t文本',
    '\r文本',
    '\n文本',
    "'=y",
    'a"b',
    'a,b',
  ]
  const expected = `'=x,' +x,'-x,'@x,'　＝x,'＋,'－,'＠,'\t文本,"'\r文本","'\n文本",'=y,"a""b","a,b"`
  expect(await encode(fields, [fields, fields])).toBe('\uFEFF' + (expected + '\r\n').repeat(3))
  expect(
    await encode(
      ['\uFEFF头'],
      [[''], [null], [undefined], [false], [0], [1.5], [12345678901234567890n]],
    ),
  ).toBe('\uFEFF"\uFEFF头"\r\n""\r\n""\r\n""\r\nfalse\r\n0\r\n1.5\r\n12345678901234567890\r\n')
  expect(await encode(['h'], [])).toBe('\uFEFFh\r\n')
})

test('写入拒绝模糊表头、错误列数、无效值和控制字符', async () => {
  const cases: [string[], CsvCell[][], string][] = [
    [[], [], 'EMPTY_HEADER'],
    [['', ''], [], 'EMPTY_HEADER'],
    [['a', 'a'], [], 'DUPLICATE_HEADER'],
    [['=1', "'=1"], [], 'DUPLICATE_HEADER'],
    [['a'], [[]], 'COLUMN_MISMATCH'],
    [['a'], [[2 ** 53]], 'UNSAFE_INTEGER'],
    [['a'], [['\ud800']], 'INVALID_UTF8'],
    [['a'], [['危险\u0000']], 'CONTROL_CHARACTER'],
  ]
  for (const [headers, rows, reason] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- 每次复核失败后的线程回收
    await expect(encode(headers, rows)).rejects.toMatchObject({ code: 'FILE_INVALID', reason })
  }
})

test('计量真实字节、所有数据行和表头单元格', async () => {
  const bytes = Buffer.from('\uFEFFh\r\n"é""b"\r\n')
  const limits = {
    maxBytes: bytes.length,
    maxRecordBytes: 7,
    maxFieldBytes: 4,
    maxCells: 2,
    maxRows: 1,
  }
  expect(await encode(['h'], [['é"b']], config(limits))).toBe(bytes.toString())
  expect((await decode(values(bytes), config(limits))).rows).toHaveLength(1)
  for (const [key, reason] of [
    ['maxBytes', 'MAX_BYTES'],
    ['maxRecordBytes', 'MAX_RECORD_BYTES'],
    ['maxFieldBytes', 'MAX_FIELD_BYTES'],
    ['maxCells', 'MAX_CELLS'],
  ] as const) {
    const options = config({ ...limits, [key]: limits[key] - 1 })
    // oxlint-disable-next-line no-await-in-loop -- 一次仅收紧一个限额
    await Promise.all(
      [decode(values(bytes), options), encode(['h'], [['é"b']], options)].map(async (job) =>
        expect(job).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', reason }),
      ),
    )
  }
  await expect(encode(['h'], [['=1']], config({ maxFieldBytes: 2 }))).rejects.toMatchObject({
    reason: 'MAX_FIELD_BYTES',
  })
  await expect(
    decode(values(Buffer.from('h\n""\r\n ')), config({ maxRows: 1 })),
  ).rejects.toMatchObject({ reason: 'MAX_ROWS', line: 3 })
  await expect(
    decode(values(Buffer.from('h\n,')), config({ maxColumns: 1 })),
  ).rejects.toMatchObject({ reason: 'MAX_COLUMNS', column: 2 })
})

test('超大外部块、密集转义、合法超目标记录单独发送', async () => {
  const wide = '"'.repeat(400)
  const data = Array.from({ length: 70 }, (_, i) => [i % 3 ? String(i) : wide])
  const options = config({ maxBytes: 50000 })
  const text = await encode(['h'], data, options)
  const bytes = Buffer.from(text)
  let seen = 0
  for await (const event of pool.readCsv(values(bytes), options)) {
    if (event.kind === 'rows') {
      for (const row of event.rows) {
        if (row.fields[0] === wide) {
          assert.equal(event.rows.length, 1)
        }
        assert.deepEqual(row.fields, data[seen++])
      }
    }
  }
  expect(seen).toBe(data.length)
  expect(bytes.toString()).toBe(text)
})

test('稀疏双引号按实际数量预留，刚好容纳两条输入帧的批次只写一次', async () => {
  const text = '文'.repeat(150) + '"'
  const options = config()
  options.batch.targetBytes = 4 + 2 * (12 + Buffer.byteLength(text))
  const chunks = await Array.fromAsync(pool.writeCsv(['h'], values([text], [text]), options))
  expect(chunks).toHaveLength(2)
  expect(Buffer.concat(chunks).toString()).toBe('\uFEFFh\r\n' + ('"' + text + '""\r\n').repeat(2))
})

test('一个未确认批次，表头暂停不读取数据，提前退出关闭源', async () => {
  let pulled = 0,
    closed = 0
  async function* source() {
    try {
      for (;;) {
        pulled++
        yield ['行']
      }
    } finally {
      closed++
    }
  }
  const iterator = pool.writeCsv(['h'], source(), config())[Symbol.asyncIterator]()
  await iterator.next()
  await sleep(20)
  expect(pulled).toBe(0)
  await iterator.next()
  await sleep(20)
  expect(pulled).toBe(3)
  await iterator.return?.()
  expect(closed).toBe(1)
})

test('自适应限制目标区间、连续样本和冷却窗口', () => {
  const size = new BatchSize({
    ...config().batch,
    adaptive: { minBytes: 32, maxBytes: 80, cooldownMs: 20 },
  })
  for (let i = 0; i < 7; i++) {
    size.observe(32, 1, 0, 100)
  }
  expect(size.target).toBe(64)
  size.observe(32, 1, 0, 100)
  expect(size.target).toBe(80)
  for (let i = 0; i < 5; i++) {
    size.observe(32, 1, 20, 101)
  }
  expect(size.target).toBe(80)
  size.observe(32, 1, 20, 121)
  expect(size.target).toBe(40)
  for (let i = 0; i < 5; i++) {
    size.observe(32, 1, 20, 150)
  }
  expect(size.target).toBe(32)
  expect(size.rows).toBe(1)
})

test('超限配置在拉取前拒绝，错误出口没有合成标记或 cause', async () => {
  const secret = 'HIDDEN-98bd4528'
  const options = config()
  options.batch.maxInFlightBytes = 1024
  await expect(decode(values(Buffer.from(secret)), options)).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
  })
  const failed = decode(values(Buffer.from('h\n' + secret + '"')))
  const error = await failed.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(CsvError)
  expect(error).not.toHaveProperty('cause')
  expect(JSON.stringify(error) + String(error) + (error as Error).stack).not.toContain(secret)
})

function stallAfter<T>(...items: T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        async next() {
          if (index < items.length) {
            return { done: false, value: items[index++] as T }
          }
          return Promise.withResolvers<IteratorResult<T>>().promise
        },
      }
    },
  }
}

test('块末完整记录优先于下一次可能阻塞的源拉取', async () => {
  const options = config()
  const tail = 'a'.repeat(80)
  const reader = pool
    .readCsv(stallAfter(Buffer.from('h\n1\n' + tail + '\n')), options)
    [Symbol.asyncIterator]()
  try {
    await reader.next()
    await reader.next()
    expect((await reader.next()).value).toEqual({
      kind: 'rows',
      rows: [{ ordinal: 2, line: 3, fields: [tail] }],
    })
  } finally {
    await reader.return?.()
  }
})

test.each([
  [{ maxRows: 1 }, 'MAX_ROWS'],
  [{ maxCells: 2 }, 'MAX_CELLS'],
  [{ maxBytes: 10 }, 'MAX_BYTES'],
] as const)('写入确认超限后不再等待源 %s', async (limits, reason) => {
  const options = config(limits)
  const writer = pool.writeCsv(['h'], stallAfter(['1'], ['2']), options)
  await expect(Array.fromAsync(writer)).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', reason })
})

test('外部字段访问器伪造同类异常也不能回传敏感信息', async () => {
  const value = 'FAKE_SOURCE_SECRET'
  const row = ['a']
  Object.defineProperty(row, '0', {
    get() {
      throw Object.assign(new CsvError('FILE_INVALID'), { cause: value, message: value })
    },
  })
  const error = await encode(['h'], [row]).catch((e: unknown) => e)
  expect(error).toMatchObject({ code: 'SOURCE_ERROR' })
  expect(error).not.toHaveProperty('cause')
  expect(JSON.stringify(error) + String(error)).not.toContain(value)
})

test('大批立即兑现的源不会饿死取消信号', async () => {
  const options = config({ maxBytes: 0xffffffff, maxCells: 0xffffffff })
  options.batch = { maxRows: 65536, targetBytes: 1048576, maxInFlightBytes: 1048576 }
  const controller = new AbortController()
  let pulls = 0
  async function* source() {
    for (;;) {
      if (++pulls === 1) {
        setImmediate(() => controller.abort())
      }
      yield ['abc']
    }
  }
  const stream = pool.writeCsv(['h'], source(), { ...options, signal: controller.signal })
  await expect(Array.fromAsync(stream)).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(pulls).toBeLessThan(4096)
})

test('未曾拉取的 Readable 在表头暂停或销毁时异步失败也不会泄露异常', async () => {
  const source = () =>
    new Readable({
      objectMode: true,
      read() {},
      destroy(_error, done) {
        done(new Error('PRIVATE_DESTROY_MARKER'))
      },
    })
  const first = source()
  const writer = pool.writeCsv(['h'], first, config())[Symbol.asyncIterator]()
  await writer.next()
  await writer.return?.()
  expect(first.destroyed).toBe(true)
  const second = source()
  const failed = pool.writeCsv(['h'], second, config())[Symbol.asyncIterator]()
  await failed.next()
  second.destroy()
  await sleep(20)
  await expect(failed.next()).rejects.toMatchObject({ code: 'SOURCE_ERROR' })
  expect(second.listenerCount('error')).toBe(0)
})

test.each(['next', 'row'])('本地 %s 失败先固定分类，再限时释放不响应 return 的源', async (kind) => {
  const controller = new AbortController()
  const source: AsyncIterable<string[]> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (kind === 'next') {
            throw new Error('PRIVATE_MARKER')
          }
          return { done: false, value: ['x', 'y'] }
        },
        return() {
          // 在原始失败之后、清理结束之前取消，避免用线程冷启动时间猜测这一窗口。
          controller.abort()
          return Promise.withResolvers<IteratorResult<string[]>>().promise
        },
      }
    },
  }
  const writer = pool.writeCsv(['h'], source, { ...config(), signal: controller.signal })
  await expect(Array.fromAsync(writer)).rejects.toMatchObject(
    kind === 'next'
      ? { code: 'SOURCE_ERROR' }
      : { code: 'FILE_INVALID', reason: 'COLUMN_MISMATCH' },
  )
  expect(controller.signal.aborted).toBe(true)
})

test.each([
  ['=', 'MAX_FIELD_BYTES'],
  ['\0', 'CONTROL_CHARACTER'],
])('需由 Rust 校验的临界字段 %s 不等待下一行', async (field, reason) => {
  const options = config({ maxFieldBytes: 1 })
  const stream = pool.writeCsv(['h'], stallAfter([field]), options)
  await expect(Array.fromAsync(stream)).rejects.toMatchObject({ reason })
})
