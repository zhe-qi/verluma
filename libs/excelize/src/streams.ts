import { pipeline } from 'node:stream/promises'

import { interruptible, type Session } from './process.ts'
import {
  type Batch,
  check,
  decode,
  ExcelizeError,
  type ExcelizeLimits,
  isXmlText,
  type RowBatch,
  type Sheet,
  type SheetSelector,
  tag,
  validName,
  within,
} from './protocol.ts'

export type WriteSheet = {
  name: string
  columns: readonly { header: string; width?: number }[]
  rows: AsyncIterable<readonly string[]> | Iterable<readonly string[]>
}

async function* guarded<T>(source: AsyncIterable<T> | Iterable<T>, signal: AbortSignal) {
  const iterator =
    Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]()
  let done = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = iterator.next()
      // oxlint-disable-next-line no-await-in-loop -- 单一未决拉取，按消费速度向上游申请下一项
      const step = 'then' in next ? await interruptible(next, signal) : next
      if (step.done) {
        done = true
        break
      }
      yield step.value
    }
  } finally {
    if (!done && iterator.return) {
      // 不让未处理取消的异步生成器阻止进程回收，同时保证 return 被调用。
      const released = Promise.resolve(iterator.return())
      if (signal.aborted) {
        void Promise.allSettled([released])
      } else {
        await interruptible(released, signal)
      }
    }
  }
}

export async function upload(
  session: Session,
  source: AsyncIterable<Uint8Array>,
  limits: ExcelizeLimits,
) {
  let bytes = 0
  let ended = false
  const block = Math.min(limits.maxFrameBytes - 1, 256 * 1024)
  const send = async () => {
    await pipeline(
      guarded(source, session.signal),
      async (chunks) => {
        for await (const chunk of chunks) {
          within(chunk.byteLength <= Math.min(limits.maxInputBytes, limits.maxTempBytes) - bytes)
          bytes += chunk.byteLength
          for (let offset = 0; offset < chunk.byteLength; offset += block) {
            // oxlint-disable-next-line no-await-in-loop -- 一次只允许一块占用管道
            await session.send(tag.file, chunk.subarray(offset, offset + block))
          }
        }
      },
      { signal: session.signal },
    )
    ended = true
    await session.send(tag.end)
  }
  // 若子进程在接收文件时已因磁盘错误拒绝，不能继续等待输入流。
  const receive = async () => {
    const frame = await session.receive()
    check(ended)
    return frame
  }
  const [first] = await Promise.all([receive(), send()])
  return { bytes, first }
}

export function rowDecoder(limits: ExcelizeLimits, sheets: readonly SheetSelector[]) {
  let ordinal = 0
  let sequence = 0
  let previous: Sheet | undefined
  let line = 0
  let cells = 0
  const seen = new Set<number>()
  return (body: Buffer, batch: Batch): RowBatch => {
    let offset = 0
    const integer = () => {
      check(offset + 4 <= body.length)
      const value = body.readUInt32LE(offset)
      offset += 4
      return value
    }
    const text = () => {
      const length = integer()
      check(length <= body.length - offset && length <= 32767 * 3)
      const value = decode(body.subarray(offset, offset + length))
      offset += length
      return value
    }
    const index = integer()
    const name = text()
    check(index < limits.maxSheets && validName(name))
    check(integer() === ++sequence)
    const count = integer()
    check(count > 0 && count <= batch.rows && count <= (body.length - offset) / 8)
    check(count === 1 || body.length - offset <= batch.bytes)
    if (previous?.index !== index) {
      // 空工作表没有行帧，后续工作表仍须保持指定顺序。
      check(!seen.has(index))
      const matches = (selector: SheetSelector) =>
        'index' in selector ? selector.index === index : selector.name === name
      while (ordinal < sheets.length && !matches(sheets[ordinal]!)) {
        ordinal++
      }
      check(ordinal < sheets.length)
      ordinal++
      seen.add(index)
      previous = { index, name }
      line = 0
    }
    check(previous.name === name)
    const rows: { line: number; fields: string[] }[] = []
    for (let i = 0; i < count; i++) {
      check(integer() === ++line && line <= limits.maxRows)
      const columns = integer()
      check(
        columns <= limits.maxColumns &&
          columns <= limits.maxCells - cells &&
          columns <= (body.length - offset) / 4,
      )
      cells += columns
      const fields: string[] = []
      for (let j = 0; j < columns; j++) {
        const value = text()
        check(value.length <= 32767 && isXmlText(value))
        fields.push(value)
      }
      rows.push({ line, fields })
    }
    check(offset === body.length)
    return { sheet: { index, name }, rows }
  }
}

function validate(value: string, sheetIndex: number, row: number, column: number) {
  const position = { sheetIndex, row, column }
  if (typeof value !== 'string' || !isXmlText(value)) {
    throw new ExcelizeError('FILE_INVALID', position)
  }
  within(value.length <= 32767, position)
  let count = 0
  for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', i + 1)) {
    within(++count <= 253, position)
  }
}

function encodeSheet(
  sheet: WriteSheet,
  sheetIndex: number,
  limits: ExcelizeLimits,
  sampleRows: number,
) {
  const { name, columns } = sheet
  within(columns.length > 0 && columns.length <= limits.maxColumns, { sheetIndex, row: 1 })
  let length = Buffer.byteLength(JSON.stringify({ name, columns: [], sampleRows })) + 1
  const encoded = columns.map(({ header, width }, i) => {
    validate(header, sheetIndex, 1, i + 1)
    check(width === undefined || (Number.isFinite(width) && width > 0 && width <= 255))
    const column = { header, width }
    length += Buffer.byteLength(JSON.stringify(column)) + (i === 0 ? 0 : 1)
    within(length <= limits.maxFrameBytes, { sheetIndex, row: 1, column: i + 1 })
    return column
  })
  return Buffer.from(JSON.stringify({ name, columns: encoded, sampleRows }))
}

function encodeRows(
  sheet: Sheet,
  sequence: number,
  line: number,
  rows: readonly (readonly string[])[],
  bytes: number,
) {
  const out = Buffer.allocUnsafe(bytes)
  let offset = 0
  const uint = (n: number) => {
    offset = out.writeUInt32LE(n, offset)
  }
  const text = (value: string) => {
    uint(Buffer.byteLength(value))
    offset += out.write(value, offset, 'utf8')
  }
  uint(sheet.index)
  text(sheet.name)
  uint(sequence)
  uint(rows.length)
  for (const fields of rows) {
    uint(line++)
    uint(fields.length)
    for (const field of fields) {
      text(field)
    }
  }
  check(offset === bytes)
  return out
}

// 仅在显式开启后调节。按实际字节截批，写入还按近期平均行宽预估下一批行数。
export function batchTarget(batch: Batch) {
  let mean = 0
  let last = performance.now()
  let fast = 0
  return {
    rows: batch.rows,
    bytes: batch.bytes,
    observe(started: number, size: number, count: number) {
      if (!batch.adaptive) {
        return
      }
      const now = performance.now()
      const took = now - started
      const { minBytes, cooldownMs } = batch.adaptive
      mean = mean ? 0.8 * mean + (0.2 * size) / count : size / count
      fast = took < 10 ? fast + 1 : 0
      if (now - last >= cooldownMs) {
        if (took > 40) {
          this.bytes = Math.max(minBytes, Math.floor(this.bytes / 2))
          last = now
        } else if (fast >= 3) {
          this.bytes = Math.min(batch.bytes, Math.ceil(this.bytes * 1.25))
          fast = 0
          last = now
        }
      }
      this.rows = Math.max(1, Math.min(batch.rows, Math.floor(this.bytes / mean)))
    },
  }
}

export async function writeSheets(
  session: Session,
  sheets: readonly WriteSheet[],
  limits: ExcelizeLimits,
  batch: Batch,
) {
  within(sheets.length > 0 && sheets.length <= limits.maxSheets)
  const names = new Set<string>()
  let cells = 0
  let sequence = 0
  for (const [index, sheet] of sheets.entries()) {
    const { name, columns } = sheet
    if (!validName(name) || names.has(name.toLowerCase())) {
      throw new ExcelizeError('FILE_INVALID', { sheetIndex: index })
    }
    names.add(name.toLowerCase())
    within(columns.length <= limits.maxCells - cells, { sheetIndex: index, row: 1 })
    cells += columns.length
    // 只有数组可重放。样本按原有帧预算单独发送，Go 只保留列宽，不缓存整批样本。
    const sample =
      Array.isArray(sheet.rows) && columns.some((c) => c.width === undefined)
        ? sheet.rows.slice(0, 100)
        : []
    // oxlint-disable-next-line no-await-in-loop -- 每张表独立开启流式写入器
    await session.acknowledge(tag.sheet, encodeSheet(sheet, index, limits, sample.length))
    const target = batchTarget(batch)
    const headerBytes = 16 + Buffer.byteLength(name)
    const sendRows = async (
      kind: typeof tag.sample | typeof tag.rows,
      source: WriteSheet['rows'],
    ) => {
      let used = cells
      let line = 1
      let buffered = 0
      let pending: (readonly string[])[] = []
      const flush = async () => {
        const body = encodeRows(
          { index, name },
          ++sequence,
          line - pending.length + 1,
          pending,
          headerBytes + buffered,
        )
        const started = performance.now()
        await session.acknowledge(kind, body)
        target.observe(started, buffered, pending.length)
        pending = []
        buffered = 0
      }
      for await (const fields of guarded(source, session.signal)) {
        const row = line + 1
        const position = { sheetIndex: index, row }
        within(row <= limits.maxRows && fields.length <= limits.maxCells - used, position)
        if (fields.length !== columns.length) {
          throw new ExcelizeError('FILE_INVALID', position)
        }
        used += fields.length
        let size = 8 + 4 * fields.length
        for (const [j, value] of fields.entries()) {
          validate(value, index, row, j + 1)
          size += Buffer.byteLength(value)
          within(headerBytes + size + 1 <= limits.maxFrameBytes, { ...position, column: j + 1 })
        }
        if (
          pending.length &&
          (buffered + size > target.bytes ||
            headerBytes + buffered + size + 1 > limits.maxFrameBytes)
        ) {
          await flush()
        }
        line = row
        pending.push([...fields])
        buffered += size
        if (pending.length >= target.rows || buffered >= target.bytes) {
          await flush()
        }
      }
      if (pending.length) {
        await flush()
      }
      return used
    }
    if (sample.length) {
      // oxlint-disable-next-line no-await-in-loop -- 样本确认完毕才允许发送正式数据
      await sendRows(tag.sample, sample)
    }
    // oxlint-disable-next-line no-await-in-loop -- 仅对正式数据累计工作簿用量
    cells = await sendRows(tag.rows, sheet.rows)
    // oxlint-disable-next-line no-await-in-loop -- 等待表刷新成功后再开下一张表
    await session.acknowledge(tag.sheetEnd)
  }
  await session.send(tag.end)
}
