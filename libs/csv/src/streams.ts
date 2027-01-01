import { setImmediate as yieldTurn } from 'node:timers/promises'

import { failure, type Command, type Session } from './protocol.ts'
import { CsvError, type CsvCell, type CsvEvent, type CsvOptions } from './types.ts'

// 只保留当前 next 的拒绝回调。反复 race 同一个永不结算的 Promise 会累积回调。
function input<T>(
  source: AsyncIterable<T>,
  session: Session,
  prepare?: (value: T) => T,
): AsyncIterableIterator<T> {
  const { signal } = session
  signal.throwIfAborted()
  let iterator: AsyncIterator<T>
  try {
    iterator = source[Symbol.asyncIterator]()
  } catch {
    throw new CsvError('SOURCE_ERROR')
  }
  let rejectPull: (() => void) | undefined
  let ended = false
  function interrupt() {
    rejectPull?.()
  }
  signal.addEventListener('abort', interrupt, { once: true })
  async function close() {
    if (ended) {
      return
    }
    ended = true
    // 先允许协作式源执行异步清理。失去响应的生成器可能把 return 永久排在 next 后。
    let timer: NodeJS.Timeout | undefined
    try {
      const closing = iterator.return?.()
      if (closing) {
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 100)
          closing.then(
            () => resolve(),
            () => resolve(),
          )
        })
      }
      // oxlint-disable-next-line verluma/no-empty-catch -- 源的清理异常不得覆盖已确认的失败原因
    } catch {
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
    }
  }
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      try {
        signal.throwIfAborted()
        const next = iterator.next()
        const item = await new Promise<IteratorResult<T>>((resolve, reject) => {
          rejectPull = reject
          if (signal.aborted) {
            reject()
          }
          next.then(resolve, reject)
        })
        rejectPull = undefined
        signal.throwIfAborted()
        if (item.done) {
          ended = true
          signal.removeEventListener('abort', interrupt)
          return { done: true, value: undefined }
        }
        return { done: false, value: prepare ? prepare(item.value) : item.value }
      } catch {
        session.fail(new CsvError('SOURCE_ERROR'))
        await close()
        signal.throwIfAborted()
        throw new CsvError('SOURCE_ERROR')
      }
    },
    async return() {
      await close()
      return { done: true, value: undefined }
    },
  }
}

export class BatchSize {
  target: number
  private width = 0
  private streak = 0
  private changed = 0
  private readonly batch: CsvOptions['batch']

  constructor(batch: CsvOptions['batch']) {
    this.batch = batch
    this.target = batch.targetBytes
  }

  get rows() {
    return this.width === 0
      ? this.batch.maxRows
      : Math.max(1, Math.min(this.batch.maxRows, Math.floor(this.target / this.width)))
  }

  observe(bytes: number, count: number, waitMs: number, now: number) {
    const width = bytes / count
    this.width = this.width === 0 ? width : (this.width * 3 + width) / 4
    const range = this.batch.adaptive
    if (!range) {
      return
    }
    if (waitMs >= 8) {
      this.streak = Math.min(this.streak, 0) - 1
    } else if (waitMs <= 2) {
      this.streak = Math.max(this.streak, 0) + 1
    } else {
      this.streak = 0
    }
    if (now - this.changed < range.cooldownMs) {
      return
    }
    if (this.streak <= -3) {
      this.target = Math.max(range.minBytes, Math.floor(this.target / 2))
    } else if (this.streak >= 8) {
      this.target = Math.min(range.maxBytes, Math.ceil(this.target * 1.25))
    } else {
      return
    }
    this.streak = 0
    this.changed = now
  }
}

function invalid(): never {
  throw new CsvError('PROTOCOL_ERROR')
}

async function ack(session: Session, command: Command) {
  if ((await session.send(command)).kind !== 'ack') {
    invalid()
  }
}

async function* chunks(source: AsyncIterable<Uint8Array>, session: Session, cap: number) {
  let empty = 0
  // 在 next 的独立作用域脱离源视图，避免生成器挂起时保留小视图背后的大缓冲区。
  const parts = input(source, session, (value) => {
    if (!(value instanceof Uint8Array)) {
      throw new CsvError('SOURCE_ERROR')
    }
    if (
      value.byteLength <= cap ||
      (value.byteLength <= 256 * 1024 && value.buffer.byteLength > value.byteLength)
    ) {
      return new Uint8Array(value)
    }
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  })
  for await (const chunk of parts) {
    if (!chunk.byteLength) {
      if (++empty % 256 === 0) {
        await yieldTurn()
      }
    } else if (chunk.byteLength <= cap) {
      yield chunk as Uint8Array<ArrayBuffer>
    } else {
      for (let offset = 0; offset < chunk.byteLength; offset += cap) {
        yield chunk.slice(offset, offset + cap)
      }
    }
  }
}

export async function* read(
  session: Session,
  source: AsyncIterable<Uint8Array>,
  options: CsvOptions,
): AsyncGenerator<CsvEvent> {
  const { limits, batch } = options
  const size = new BatchSize(batch)
  await ack(session, {
    op: 'start',
    policy: { limits, batch, sourcePositions: options.sourcePositions },
  })
  let expected = 0
  const parts = chunks(source, session, Math.min(256 * 1024, batch.maxInFlightBytes))
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- 收到需要输入的响应后才读取下一块
      const part = await parts.next()
      // oxlint-disable-next-line no-await-in-loop -- 保持输入和结束帧顺序
      await ack(session, part.done ? { op: 'finish' } : { op: 'push', bytes: part.value })
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- 消费方确认上一批后再续发额度
        const result = await session.send({ op: 'pull', target: size.target, rows: size.rows })
        if (result.kind === 'done' && part.done && expected > 0) {
          return
        }
        if (result.kind === 'need' && !part.done) {
          break
        }
        if (result.kind !== 'event' || result.ordinal !== expected) {
          invalid()
        }
        const event = result.event
        if (event.kind === 'header') {
          if (expected !== 0) {
            invalid()
          }
          expected = 1
          yield event
        } else {
          if (
            expected === 0 ||
            !event.rows.length ||
            event.rows.length > size.rows ||
            (event.rows.length > 1 && result.length > size.target)
          ) {
            invalid()
          }
          for (const row of event.rows) {
            if (row.ordinal !== expected++) {
              invalid()
            }
          }
          const start = performance.now()
          yield event
          const now = performance.now()
          size.observe(result.length, event.rows.length, now - start, now)
        }
      }
    }
  } finally {
    await parts.return(undefined)
  }
}

function cellText(value: CsvCell, header: boolean, column: number) {
  if (typeof value === 'string') {
    return value
  }
  if (header) {
    throw failure('INVALID_CELL', 1, column)
  }
  if (value === null || value === undefined) {
    return ''
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw failure('UNSAFE_INTEGER', undefined, column)
    }
  } else if (typeof value !== 'boolean' && typeof value !== 'bigint') {
    throw failure('INVALID_CELL', undefined, column)
  }
  return String(value)
}

// 每个双引号只增加一个字节。密集场景限制主线程搜索次数，未扫描部分每个
// UTF-16 码元至多对应一个双引号，仍能给出安全上界。
function quoteBudget(field: string) {
  const maxSearches = 16
  let start = 0
  for (let count = 0; count < maxSearches; count++) {
    const next = field.indexOf('"', start)
    if (next < 0) {
      return count
    }
    start = next + 1
  }
  return maxSearches + field.length - start
}

function record(row: readonly CsvCell[], limits: CsvOptions['limits'], width?: number) {
  const header = width === undefined
  if (!Array.isArray(row)) {
    throw failure('INVALID_CELL')
  }
  let columns: number
  try {
    columns = row.length
  } catch {
    throw new CsvError('SOURCE_ERROR')
  }
  if (!Number.isSafeInteger(columns) || columns < 0) {
    throw failure('INVALID_CELL')
  }
  if (columns > limits.maxColumns) {
    throw failure('MAX_COLUMNS')
  }
  if (header && columns === 0) {
    throw failure('EMPTY_HEADER', 1)
  }
  if (!header && columns !== width) {
    throw failure('COLUMN_MISMATCH')
  }
  const fields: string[] = []
  let frame = 8 + 4 * columns
  let output = columns + 1
  let verify = false
  for (let i = 0; i < columns; ++i) {
    let value: CsvCell
    try {
      value = row[i]
    } catch {
      throw new CsvError('SOURCE_ERROR')
    }
    const field = cellText(value, header, i + 1)
    if (field.length > limits.maxFieldBytes) {
      throw failure('MAX_FIELD_BYTES', undefined, i + 1)
    }
    if (field.length > limits.maxRecordBytes) {
      throw failure('MAX_RECORD_BYTES')
    }
    if (!field.isWellFormed()) {
      throw failure('INVALID_UTF8', undefined, i + 1)
    }
    const bytes = Buffer.byteLength(field)
    if (bytes > limits.maxFieldBytes) {
      throw failure('MAX_FIELD_BYTES', undefined, i + 1)
    }
    // 可能因中和超长或含不允许的控制字符，先交 Rust 确认再拉取下一行。
    verify ||= bytes === limits.maxFieldBytes || /[\p{Cc}--[\t\n\r]]/v.test(field)
    frame += bytes
    if (frame - 8 - 4 * columns + columns - 1 > limits.maxRecordBytes) {
      throw failure('MAX_RECORD_BYTES')
    }
    // 给每格预留一次中和、两侧引号和内部双写。实际转义和硬上限由 Rust 判定。
    output += bytes + 3 + quoteBudget(field)
    fields.push(field)
  }
  return { fields, frame, output, verify }
}

export async function* write(
  session: Session,
  headers: readonly string[],
  rows: AsyncIterable<readonly CsvCell[]>,
  options: CsvOptions,
): AsyncGenerator<Uint8Array> {
  const { limits, batch } = options
  const size = new BatchSize(batch)
  const header = record(headers, limits)
  await ack(session, { op: 'start', policy: { limits, batch } })
  // 只读到首次超限，仍由 Rust 在实际物理位置报错。
  const totalRecords = Math.min(
    (limits.maxRows ?? 0xffffffff) + 1,
    Math.floor(limits.maxCells / header.fields.length),
  )
  let ordinal = 0
  let written = 0
  async function emit(fields: string[][], frameLength: number) {
    await ack(session, { op: 'push', fields, ordinal, frameLength })
    const data = await session.send({ op: 'pull', target: size.target, rows: size.rows })
    if (
      data.kind !== 'bytes' ||
      data.ordinal !== ordinal ||
      !data.bytes.length ||
      data.bytes.length > batch.maxInFlightBytes ||
      (fields.length > 1 && data.bytes.length > size.target)
    ) {
      invalid()
    }
    written += data.bytes.length
    ordinal += fields.length
    return data.bytes
  }
  async function drained() {
    if (
      (await session.send({ op: 'pull', target: size.target, rows: size.rows })).kind !== 'need'
    ) {
      invalid()
    }
  }

  const source = input(rows, session)
  let pending: ReturnType<typeof record> | undefined
  let ended = false
  try {
    yield await emit([header.fields], 4 + header.frame)
    await drained()
    while (!ended) {
      const fields: string[][] = []
      let frame = 4
      let output = 0
      const capacity = Math.min(size.rows, totalRecords - ordinal)
      while (
        !fields.length ||
        (fields.length < capacity &&
          Math.max(frame, output) < size.target &&
          written + output < limits.maxBytes)
      ) {
        if (fields.length && fields.length % 512 === 0) {
          // oxlint-disable-next-line no-await-in-loop -- 同步兑现的长序列也要给取消信号和计时器执行机会
          await yieldTurn()
          session.signal.throwIfAborted()
        }
        if (!pending) {
          // oxlint-disable-next-line no-await-in-loop -- 只允许一次未决拉取
          const next = await source.next()
          if (next.done) {
            ended = true
            break
          }
          pending = record(next.value, limits, header.fields.length)
        }
        if (
          fields.length &&
          Math.max(frame + pending.frame, output + pending.output) > size.target
        ) {
          break
        }
        fields.push(pending.fields)
        frame += pending.frame
        output += pending.output
        const checkRecord = pending.verify || pending.output - 2 > limits.maxRecordBytes
        pending = undefined
        if (checkRecord) {
          break
        }
      }
      if (!fields.length) {
        break
      }
      // oxlint-disable-next-line no-await-in-loop -- 编码完成后才能提交当前批
      const bytes = await emit(fields, frame)
      const start = performance.now()
      yield bytes
      const now = performance.now()
      size.observe(Math.max(frame, bytes.length), fields.length, now - start, now)
      // oxlint-disable-next-line no-await-in-loop -- 下游恢复后才确认写入并继续拉取
      await drained()
    }
    await ack(session, { op: 'finish' })
    if (
      (await session.send({ op: 'pull', target: size.target, rows: size.rows })).kind !== 'done'
    ) {
      invalid()
    }
  } catch (error) {
    session.fail(error instanceof CsvError ? error : new CsvError('SOURCE_ERROR'))
    throw error
  } finally {
    await source.return?.()
  }
}
