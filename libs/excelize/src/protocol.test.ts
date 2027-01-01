import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  checkExcelize,
  ExcelizeError,
  type ExcelizeLimits,
  inspectWorkbook,
  readRows,
  readStructuredRows,
  writeRows,
  type WriteSheet,
} from './index.ts'
import { frames, tag } from './protocol.ts'
import { rowDecoder } from './streams.ts'
import { structuredBatches } from './structured.ts'

const limits: ExcelizeLimits = {
  maxInputBytes: 16 << 20,
  maxOutputBytes: 16 << 20,
  maxTempBytes: 64 << 20,
  maxUnzipBytes: 64 << 20,
  maxRows: 1048576,
  maxColumns: 64,
  maxSheets: 8,
  maxCells: 2000000,
  maxFrameBytes: 4 << 20,
  timeoutMs: 10000,
  memoryBytes: 256 << 20,
  cpu: 1,
  maxProcesses: 1,
  maxQueue: 1,
  queueTimeoutMs: 1000,
}
const options = { signal: new AbortController().signal, limits, batch: { rows: 2, bytes: 80 } }
const sheet: WriteSheet = {
  name: '明细',
  columns: [
    { header: '编号', width: 25 },
    { header: '说明', width: 32 },
  ],
  rows: [
    ['00123', '=1+1'],
    ['12345678901234567890', ' +2'],
    ['', '测试\n🌐'],
    ['-3', '@前缀'],
  ],
}

async function* source(...chunks: Uint8Array[]) {
  yield* chunks
}

async function workbook(sheets: readonly WriteSheet[] = [sheet], settings = options) {
  const chunks: Uint8Array[] = []
  const result = await writeRows({
    ...settings,
    sheets,
    output: {
      write: async (chunk) => {
        chunks.push(chunk)
      },
    },
  })
  const file = Buffer.concat(chunks)
  expect(result.bytes).toBe(file.length)
  expect(file.subarray(0, 4)).toEqual(Buffer.of(80, 75, 3, 4))
  return file
}

function binaryFrame(kind: number, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(5)
  header.writeUInt32LE(1 + body.length)
  header[4] = kind
  return Buffer.concat([header, body])
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('真实工作簿', () => {
  it('结构化读取保留物理行列、类型与格式，公式前缀文本仍是文本', async () => {
    const file = await workbook()
    const batches = await Array.fromAsync(readStructuredRows(source(file), options))
    expect(batches[0]?.sheet).toMatchObject({ name: '明细', width: 2, visible: true })
    expect(batches.flatMap((b) => b.rows).map((row) => row.line)).toEqual([1, 2, 3, 4, 5])
    expect(batches.flatMap((b) => b.rows)[1]?.cells[1]).toMatchObject({
      column: 2,
      type: 'inlineStr',
      value: '=1+1',
      formatId: 49,
      formula: false,
    })
    await checkExcelize(options.signal)
  })

  it('结构化读取取消时回收等待确认的进程，协议检查也响应取消与缺件', async () => {
    const file = await workbook()
    const controller = new AbortController()
    const reader = readStructuredRows(source(file), { ...options, signal: controller.signal })
    expect((await reader.next()).done).toBe(false)
    controller.abort()
    await expect(reader.next()).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(checkExcelize(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(checkExcelize(options.signal)).resolves.toBeUndefined()
    await expect(
      readStructuredRows(source(file), {
        ...options,
        limits: { ...limits, maxOutputBytes: 1 },
      }).next(),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    vi.stubEnv('EXCELIZE_BIN_PATH', './missing')
    await expect(checkExcelize(options.signal)).rejects.toMatchObject({ code: 'BINARY_MISSING' })
  })

  it('首表仅表头，按名称和索引指定顺序，保留空字段、公式前缀与物理行号', async () => {
    const file = await workbook([{ ...sheet, name: '空模板', rows: [] }, sheet])
    const inspected = await inspectWorkbook(
      source(file.subarray(0, 3), Buffer.alloc(0), file.subarray(3)),
      options,
    )
    expect(inspected.sheets).toEqual([
      { index: 0, name: '空模板', visible: true, dimension: expect.any(String) },
      { index: 1, name: '明细', visible: true, dimension: expect.any(String) },
    ])
    const batches = await Array.fromAsync(
      readRows(source(file), {
        ...options,
        sheet: [{ name: '明细' }, { index: 0 }],
        values: 'raw',
      }),
    )
    expect(batches.every((b) => b.rows.length <= 2)).toBe(true)
    expect(
      batches.flatMap((b) => b.rows.map((row) => [b.sheet.index, row.line, ...row.fields])),
    ).toEqual([
      [1, 1, '编号', '说明'],
      [1, 2, '00123', '=1+1'],
      [1, 3, '12345678901234567890', ' +2'],
      [1, 4, '', '测试\n🌐'],
      [1, 5, '-3', '@前缀'],
      [0, 1, '编号', '说明'],
    ])
    expect(await Array.fromAsync(readRows(source(file), options))).toEqual([
      {
        sheet: { index: 0, name: '空模板' },
        rows: [{ line: 1, fields: ['编号', '说明'] }],
      },
    ])
  })

  it('自动列宽的样本跨多个小帧传输，只对正式数据计费，显式列和空表可混用', async () => {
    const columns = [{ header: '自动' }, { header: '显式', width: 7.5 }]
    const rows = Array.from({ length: 101 }, (_, i) => ['中'.repeat(200), String(i)])
    const file = await workbook(
      [
        { ...sheet, columns, rows },
        { name: '空表', columns, rows: [] },
      ],
      { ...options, limits: { ...limits, maxRows: 102, maxCells: 206 } },
    )
    const result = await Array.fromAsync(readRows(source(file), options))
    expect(result.flatMap((b) => b.rows.map((r) => r.fields))).toEqual([['自动', '显式'], ...rows])
  })

  it('未选中的第二表也计入预检，三个入口都在首批返回前拒绝', async () => {
    const file = await workbook([
      { ...sheet, rows: [] },
      { ...sheet, name: '附表' },
    ])
    const settings = { ...options, limits: { ...limits, maxCells: 11 } }
    const expected = { code: 'LIMIT_EXCEEDED', reason: 'WORKBOOK_CELLS' }
    await expect(inspectWorkbook(source(file), settings)).rejects.toMatchObject(expected)
    await expect(readRows(source(file), settings).next()).rejects.toMatchObject(expected)
    await expect(readStructuredRows(source(file), settings).next()).rejects.toMatchObject(expected)
  })

  it('超目标单行独占一批，32767 个 UTF-16 单元和 253 个换行可回读', async () => {
    const text = '中' + '👋'.repeat(16383)
    const lines = '\n'.repeat(253)
    const file = await workbook([
      {
        ...sheet,
        rows: [
          [text, lines],
          ['', '末行'],
        ],
      },
    ])
    const result = await Array.fromAsync(readRows(source(file), options))
    expect(result.map((b) => b.rows.length)).toEqual([1, 1, 1])
    expect(result[1]?.rows[0]?.fields).toEqual([text, lines])
  })

  it.each([
    {
      case: '表头',
      column: 1,
      row: 1,
      invalid: { ...sheet, columns: [{ header: '中'.repeat(32768), width: 13 }] },
    },
    { case: '正文', column: 2, row: 2, invalid: { ...sheet, rows: [['', '👋'.repeat(16384)]] } },
    { case: '换行', column: 2, row: 2, invalid: { ...sheet, rows: [['', '\n'.repeat(254)]] } },
  ])('拒绝超长 $case 并报告位置', async ({ invalid, row, column }) => {
    await expect(workbook([invalid])).rejects.toMatchObject({
      code: 'LIMIT_EXCEEDED',
      sheetIndex: 0,
      row,
      column,
    })
  })

  it('错误文本不泄漏原值，不接受未配对代理项、非法字符或错位列', async () => {
    const marker = '合成字段_绝不能写入错误对象'
    const task = workbook([{ ...sheet, rows: [[marker, marker + '\u0000']] }])
    await expect(task).rejects.toMatchObject({
      code: 'FILE_INVALID',
      sheetIndex: 0,
      row: 2,
      column: 2,
    })
    const error = await task.catch((e) => e)
    expect(JSON.stringify(error)).not.toContain(marker)
    expect(error.cause).toBeUndefined()
    await expect(workbook([{ ...sheet, rows: [['\ud800', '']] }])).rejects.toMatchObject({
      code: 'FILE_INVALID',
    })
    await expect(workbook([{ ...sheet, rows: [['错位']] }])).rejects.toMatchObject({
      code: 'FILE_INVALID',
    })
  })

  it('拒绝坏 ZIP、未找到的工作表和输入、解压、临时盘、输出、累计格数与行数超额', async () => {
    const file = await workbook()
    await expect(inspectWorkbook(source(file.subarray(0, 128)), options)).rejects.toMatchObject({
      code: 'FILE_INVALID',
    })
    await expect(
      readRows(source(file), { ...options, sheet: { name: '没有' } }).next(),
    ).rejects.toMatchObject({ code: 'FILE_INVALID' })
    const limited = (l: Partial<ExcelizeLimits>) => ({ ...options, limits: { ...limits, ...l } })
    await expect(
      inspectWorkbook(source(file), limited({ maxInputBytes: file.length - 1 })),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    await expect(
      inspectWorkbook(source(file), limited({ maxTempBytes: file.length - 1 })),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    await expect(
      inspectWorkbook(source(file), limited({ maxUnzipBytes: 128 })),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    await expect(workbook([sheet], limited({ maxOutputBytes: 128 }))).rejects.toMatchObject({
      code: 'LIMIT_EXCEEDED',
    })
    await expect(workbook([sheet, sheet], limited({ maxCells: 9 }))).rejects.toMatchObject({
      code: 'LIMIT_EXCEEDED',
    })
    await expect(
      Array.fromAsync(readRows(source(file), limited({ maxRows: 2 }))),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', row: 3 })
    await expect(
      workbook([{ ...sheet, rows: [['中'.repeat(30000), '']] }], limited({ maxFrameBytes: 65536 })),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', row: 2, column: 1 })
  })

  it('可选的慢消费调节减小下一批，仍完整返回所有行', async () => {
    const batch = { rows: 50, bytes: 400, adaptive: { minBytes: 120, cooldownMs: 5 } }
    const rows = Array.from({ length: 100 }, () => ['编号', '中文'])
    const file = await workbook([{ ...sheet, rows }], { ...options, batch })
    const reader = readRows(source(file), { ...options, batch })
    const first = await reader.next()
    expect(first.done).toBeFalsy()
    await pause(55)
    const remaining = await Array.fromAsync(reader)
    expect(remaining[0]?.rows.length).toBeLessThan(first.value!.rows.length)
    expect(remaining.flatMap((b) => b.rows).at(-1)?.line).toBe(101)
  })
})

describe('帧验证', () => {
  const cell = {
    column: 1,
    type: 'n',
    visible: true,
    formula: false,
    value: '1',
    formatId: 0,
    format: '',
  }
  it.each([
    ['公式夹带缓存', [{ ...cell, formula: true }]],
    ['隐藏列夹带原值', [{ ...cell, visible: false }]],
    ['列重复', [cell, cell]],
    ['列越界', [{ ...cell, column: 3 }]],
    ['未知类型', [{ ...cell, type: 'unknown' }]],
    ['自定义格式缺失', [{ ...cell, formatId: 164 }]],
  ])('结构化行拒绝%s', async (_, cells) => {
    const first = {
      type: tag.info,
      body: Buffer.from(
        JSON.stringify({
          index: 0,
          name: '表',
          visible: true,
          sheetCount: 1,
          rowCount: 1,
          width: 2,
          date1904: false,
          reviewRequired: false,
          merges: [],
        }),
      ),
    }
    const body = Buffer.concat([
      Buffer.of(1, 0, 0, 0),
      Buffer.from(JSON.stringify([{ line: 1, visible: true, cells }])),
    ])
    const session = {
      send: vi.fn<() => Promise<void>>(),
      receive: async () => ({ type: tag.rows, body }),
    }
    await expect(
      structuredBatches(session, first, limits, options.batch).next(),
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
    expect(session.send).not.toHaveBeenCalled()
  })

  it('每个分割位置均能处理半帧和粘包', async () => {
    const a = Buffer.from('👋中文')
    const bytes = Buffer.concat([binaryFrame(tag.rows, a), binaryFrame(tag.ack)])
    for (let i = 0; i <= bytes.length; i++) {
      // oxlint-disable-next-line no-await-in-loop -- 按字节边界逐一验证
      const parsed = await Array.fromAsync(
        frames(source(bytes.subarray(0, i), bytes.subarray(i)), 65536),
      )
      expect(parsed).toEqual([
        { type: tag.rows, body: a },
        { type: tag.ack, body: Buffer.alloc(0) },
      ])
    }
  })
  it.each([
    Buffer.of(1, 0, 0),
    Buffer.of(2, 0, 0, 0, tag.rows),
    Buffer.of(255, 255, 255, 255, tag.rows),
    Buffer.of(0, 0, 0, 0, tag.ack),
    binaryFrame(255),
    binaryFrame(tag.ack, Buffer.of(1)),
    binaryFrame(tag.error, Buffer.of(255)),
    binaryFrame(tag.error, Buffer.from('{"code":"FILE_INVALID","reason":"越界原文"}')),
    binaryFrame(tag.error, Buffer.from('{"code":"IO_ERROR","reason":"ZIP_INVALID"}')),
    binaryFrame(tag.error, Buffer.from('{"code":"LIMIT_EXCEEDED","reason":"ROWS"}')),
  ])('拒绝截断、超限、错误类型、非空 ACK 和非法 UTF-8 %i', async (data) => {
    await expect(Array.fromAsync(frames(source(data), 65536))).rejects.toMatchObject({
      code: 'PROTOCOL_ERROR',
    })
  })
  it('拒绝错序、截断、过多列、无效 UTF-8 和行批尾随字节', () => {
    const row = Buffer.from([
      0, 0, 0, 0, 1, 0, 0, 0, 65, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 66,
    ])
    const read = () => rowDecoder(limits, [{ index: 0 }])
    const decoder = read()
    expect(decoder(row, options.batch).rows).toEqual([{ line: 1, fields: ['B'] }])
    expect(() => decoder(row, options.batch)).toThrow(ExcelizeError)
    expect(() => read()(row.subarray(0, -1), options.batch)).toThrow(ExcelizeError)
    expect(() => read()(Buffer.concat([row, Buffer.of(1)]), options.batch)).toThrow(ExcelizeError)
    const bad = Buffer.from(row)
    bad[29] = 255
    expect(() => read()(bad, options.batch)).toThrow(ExcelizeError)
    bad.writeUInt32LE(0xffffffff, 21)
    expect(() => read()(bad, options.batch)).toThrow(ExcelizeError)
  })
})

describe('资源回收', () => {
  it('只回收本用户私有目录里已过期且进程退出的任务', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'excelize-sweep-'))
    try {
      vi.stubEnv('TMPDIR', temp)
      vi.stubEnv('TEMP', temp)
      const root = join(temp, 'verluma-excelize-' + (process.getuid?.() ?? 'user'))
      const active = process.pid + '-Active'
      const stale = '2147483646-OldRun'
      const recent = '2147483646-Recent'
      await mkdir(root, { mode: 0o700 })
      await Promise.all(
        [active, stale, recent, 'unrelated'].map(async (name) => {
          const dir = join(root, name)
          await mkdir(dir)
          if (name !== recent) {
            await utimes(dir, 1, 1)
          }
        }),
      )
      await workbook()
      expect((await readdir(root)).sort()).toEqual([active, recent, 'unrelated'].sort())
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
  it('读取消无需调用方再次拉取即可释放进程名额', async () => {
    const file = await workbook()
    const cancel = new AbortController()
    const reader = readRows(source(file), { ...options, signal: cancel.signal })
    expect((await reader.next()).done).toBe(false)
    cancel.abort()
    await expect(inspectWorkbook(source(file), options)).resolves.toHaveProperty('sheets')
    await expect(reader.next()).rejects.toMatchObject({ code: 'CANCELLED' })
  })
  it('暂停拉取时控制名额、取消排队、拒绝溢出和等待超时，提前结束释放名额', async () => {
    const file = await workbook()
    const reader = readRows(source(file), options)
    expect((await reader.next()).done).toBeFalsy()
    const cancel = new AbortController()
    const queued = inspectWorkbook(source(file), { ...options, signal: cancel.signal })
    await expect(inspectWorkbook(source(file), options)).rejects.toMatchObject({
      code: 'QUEUE_FULL',
    })
    cancel.abort()
    await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(
      inspectWorkbook(source(file), { ...options, limits: { ...limits, queueTimeoutMs: 10 } }),
    ).rejects.toMatchObject({ code: 'QUEUE_TIMEOUT' })
    await reader.return(undefined)
    await expect(inspectWorkbook(source(file), options)).resolves.toHaveProperty('sheets')
  })
  it('等待源期间取消，触发 iterator.return 并回收临时目录', async () => {
    const started = Promise.withResolvers<void>()
    const blocked = Promise.withResolvers<IteratorResult<Uint8Array>>()
    const close = vi.fn<() => Promise<IteratorResult<Uint8Array>>>(async () => ({
      done: true as const,
      value: undefined,
    }))
    const abort = new AbortController()
    const task = inspectWorkbook(
      {
        [Symbol.asyncIterator]: () => ({
          next() {
            started.resolve()
            return blocked.promise
          },
          return: close,
        }),
      },
      { ...options, signal: abort.signal },
    )
    await started.promise
    abort.abort()
    await expect(task).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(close).toHaveBeenCalledTimes(1)
    const root = join(tmpdir(), 'verluma-excelize-' + (process.getuid?.() ?? 'user'))
    expect((await readdir(root)).filter((d) => d.startsWith(process.pid + '-'))).toEqual([])
  })
  it('等待输出期间超时并中断接收端，错误不回显下游消息', async () => {
    let signal: AbortSignal | undefined
    const write = vi.fn<(_chunk: Uint8Array, signal: AbortSignal) => Promise<void>>(
      (_chunk: Uint8Array, aborted: AbortSignal) => {
        signal = aborted
        return new Promise<void>(() => {})
      },
    )
    await expect(
      writeRows({
        ...options,
        sheets: [sheet],
        limits: { ...limits, timeoutMs: 1000 },
        output: { write },
      }),
    ).rejects.toMatchObject({ code: 'PROCESS_TIMEOUT' })
    expect(signal?.aborted).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    await expect(
      writeRows({
        ...options,
        sheets: [sheet],
        output: {
          write: async () => {
            throw new Error('不可外传')
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'IO_ERROR', message: 'IO_ERROR' })
    await expect(workbook()).resolves.toBeTruthy()
  })
  it('拒绝相对路径和非开发环境回退', async () => {
    vi.stubEnv('EXCELIZE_BIN_PATH', './foo')
    await expect(workbook()).rejects.toMatchObject({ code: 'BINARY_MISSING' })
    vi.stubEnv('EXCELIZE_BIN_PATH', undefined)
    vi.stubEnv('NODE_ENV', 'production')
    await expect(workbook()).rejects.toMatchObject({ code: 'BINARY_MISSING' })
  })
})

describe('独立进程的协议失败', () => {
  it.each([
    ['拒绝不执行预检的旧程序', 'send(2,{...hello,version:1})', 'PROTOCOL_ERROR'],
    ['拒绝只支持普通行的旧程序', 'send(2,{...hello,version:2})', 'PROTOCOL_ERROR'],
    ['进程异常退出', 'process.exit(3)', 'PROCESS_CRASHED'],
    ['标准错误超限', 'process.stderr.write(Buffer.alloc(65537))', 'PROCESS_CRASHED'],
    ['截断', 'process.stdout.write(Buffer.of(4,0,0,0,5));process.exit(0)', 'PROTOCOL_ERROR'],
    ['缺少终帧', 'send(2,hello);process.exit(0)', 'PROTOCOL_ERROR'],
    ['终帧后仍有数据', 'await respond();send(7)', 'PROTOCOL_ERROR'],
    ['终帧长度不符', 'await respond(10)', 'PROTOCOL_ERROR'],
    [
      '非零退出码',
      'await respond();if(!(await stream.next()).done)send(7);process.stdout.end(()=>process.exit(3))',
      'PROCESS_CRASHED',
    ],
    ['忽略终止信号', "process.on('SIGTERM',()=>{});setInterval(()=>{},500)", 'PROCESS_TIMEOUT'],
  ])('%s', async (_label, behavior, code) => {
    const dir = await mkdtemp(join(tmpdir(), 'test-excelize-worker-'))
    try {
      const file = join(dir, 'worker.mjs')
      await writeFile(
        file,
        `#!${process.execPath}
if(process.env.VERLUMA_TEST_CREDENTIAL){process.exit(13)}
function send(type,obj){
  const body=Buffer.from(obj?JSON.stringify(obj):'')
  const head=Buffer.alloc(5)
  head.writeUInt32LE(body.length+1)
  head[4]=type
  process.stdout.write(Buffer.concat([head,body]))
}
let input=Buffer.alloc(0)
const stream=process.stdin.iterator({destroyOnReturn:false})
async function readFrame(){
  while(input.length<5 || input.readUInt32LE()+4>input.length){
    const part=await stream.next()
    if(part.done) process.exit(14)
    input=Buffer.concat([input,part.value])
  }
  const end=input.readUInt32LE()+4
  const frame=input.subarray(4,end)
  input=input.subarray(end)
  return frame
}
const {version,op,limits}=JSON.parse((await readFrame()).subarray(1).toString())
const hello={version,op,limits}
async function respond(bytes=1){
  send(2,hello)
  // 真实收到文件和结束帧后才回包，避免定时器与输入发送竞争。
  if((await readFrame())[0]!==3 || (await readFrame())[0]!==4) process.exit(15)
  send(5,{sheets:[{index:0,name:'测试',visible:true,dimension:'A1'}]})
  send(10,{bytes})
}
${behavior}
await stream.return()
process.stdin.resume()`,
        { mode: 0o700 },
      )
      vi.stubEnv('VERLUMA_TEST_CREDENTIAL', '不允许传给子进程')
      vi.stubEnv('EXCELIZE_BIN_PATH', file)
      const request = behavior.includes('version:2')
        ? checkExcelize(options.signal)
        : inspectWorkbook(source(Buffer.of(1)), {
            ...options,
            limits: { ...limits, timeoutMs: 1000 },
          })
      await expect(request).rejects.toMatchObject({ code })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
