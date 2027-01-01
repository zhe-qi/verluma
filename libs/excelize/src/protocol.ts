import { isDeepStrictEqual } from 'node:util'

export type ExcelizeLimits = Readonly<{
  maxInputBytes: number
  maxOutputBytes: number
  maxUnzipBytes: number
  maxTempBytes: number
  maxRows: number
  maxColumns: number
  maxCells: number
  maxFrameBytes: number
  maxSheets: number
  timeoutMs: number
  memoryBytes: number
  cpu: number
  maxProcesses: number
  maxQueue: number
  queueTimeoutMs: number
}>

export type ErrorCode =
  | 'LIMIT_EXCEEDED'
  | 'FILE_INVALID'
  | 'PROTOCOL_ERROR'
  | 'BINARY_MISSING'
  | 'CANCELLED'
  | 'PROCESS_CRASHED'
  | 'PROCESS_TIMEOUT'
  | 'IO_ERROR'
  | 'QUEUE_FULL'
  | 'QUEUE_TIMEOUT'

const reasons = {
  ZIP_INVALID: 'FILE_INVALID',
  ZIP_OVERLAP: 'FILE_INVALID',
  ZIP_OR_XML: 'FILE_INVALID',
  XML_INVALID: 'FILE_INVALID',
  WORKSHEET_TARGET: 'FILE_INVALID',
  ROW_MISMATCH: 'FILE_INVALID',
  COLUMN_ORDER: 'FILE_INVALID',
  ZIP_ENTRIES: 'LIMIT_EXCEEDED',
  PART_SIZE: 'LIMIT_EXCEEDED',
  UNZIP_SIZE: 'LIMIT_EXCEEDED',
  SHEETS: 'LIMIT_EXCEEDED',
  WORKBOOK_CELLS: 'LIMIT_EXCEEDED',
  COLUMNS: 'LIMIT_EXCEEDED',
  ROWS: 'LIMIT_EXCEEDED',
  CELLS: 'LIMIT_EXCEEDED',
} as const

type Reason = keyof typeof reasons
function isReason(value: unknown): value is Reason {
  return typeof value === 'string' && Object.hasOwn(reasons, value)
}

type Location = { sheetIndex?: number; row?: number; column?: number }

export class ExcelizeError extends Error {
  readonly code: ErrorCode
  readonly reason?: Reason
  readonly sheetIndex?: number
  readonly row?: number
  readonly column?: number

  constructor(code: ErrorCode, location: Location = {}, reason?: Reason) {
    super(code)
    this.name = 'ExcelizeError'
    this.code = code
    this.reason = reason
    this.sheetIndex = location.sheetIndex
    this.row = location.row
    this.column = location.column
  }
}

export type SheetSelector = { index: number } | { name: string }
export type Batch = {
  rows: number
  bytes: number
  adaptive?: { minBytes: number; cooldownMs: number }
}
export type Operation = 'inspect' | 'read' | 'write' | 'structured' | 'check'
export type Options = { signal: AbortSignal; limits: ExcelizeLimits; batch?: Batch }
export type Sheet = { name: string; index: number }
export type RowBatch = {
  sheet: Sheet
  rows: readonly { line: number; fields: readonly string[] }[]
}

export const protocolVersion = 3
export const tag = {
  hello: 1,
  ready: 2,
  file: 3,
  end: 4,
  info: 5,
  rows: 6,
  ack: 7,
  sheet: 8,
  sheetEnd: 9,
  done: 10,
  error: 11,
  sample: 12,
} as const

export type Frame = { type: number; body: Buffer }

export function check(ok: unknown): asserts ok {
  if (!ok) {
    throw new ExcelizeError('PROTOCOL_ERROR')
  }
}

export function within(ok: boolean, where?: Location): void {
  if (!ok) {
    throw new ExcelizeError('LIMIT_EXCEEDED', where)
  }
}

export function isXmlText(text: string) {
  return (
    text.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- XML 1.0 明确限定可用控制字符
    !/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text)
  )
}

export function validName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 31 &&
    isXmlText(name) &&
    !/[:\\/?*[\]]|^'|'$/u.test(name)
  )
}

export function handshake(
  op: Operation,
  options: Options,
  sheets?: readonly SheetSelector[],
  values?: 'raw' | 'display',
) {
  const {
    maxInputBytes,
    maxOutputBytes,
    maxUnzipBytes,
    maxTempBytes,
    maxRows,
    maxColumns,
    maxCells,
    maxFrameBytes,
    maxSheets,
    maxProcesses,
    maxQueue,
    queueTimeoutMs,
    timeoutMs,
    cpu,
    memoryBytes,
  } = options.limits
  const limits = {
    maxInputBytes,
    maxOutputBytes,
    maxUnzipBytes,
    maxTempBytes,
    maxRows,
    maxColumns,
    maxCells,
    maxFrameBytes,
    maxSheets,
  }
  const batch: Batch = options.batch ?? {
    rows: 1000,
    bytes: Math.min(4 * 1024 * 1024, maxFrameBytes - 256),
  }
  check(
    [
      maxProcesses,
      queueTimeoutMs,
      timeoutMs,
      cpu,
      memoryBytes,
      ...Object.values(limits),
      batch.rows,
      batch.bytes,
    ].every((n) => Number.isSafeInteger(n) && n > 0),
  )
  check(
    Number.isSafeInteger(maxQueue) &&
      maxQueue >= 0 &&
      timeoutMs <= 0x7fffffff &&
      queueTimeoutMs <= 0x7fffffff,
  )
  check(maxRows <= 1048576 && maxColumns <= 16384 && maxSheets <= 1024)
  check(
    maxFrameBytes >= 65536 &&
      maxFrameBytes <= 64 * 1024 * 1024 &&
      batch.rows <= 1048576 &&
      batch.bytes <= maxFrameBytes,
  )
  if (sheets) {
    within(sheets.length > 0 && sheets.length <= maxSheets)
    check(
      sheets.every((s) =>
        'index' in s
          ? Number.isInteger(s.index) && s.index >= 0 && s.index < maxSheets
          : validName(s.name),
      ),
    )
  }
  if (batch.adaptive) {
    const { minBytes, cooldownMs } = batch.adaptive
    check(
      Number.isSafeInteger(minBytes) &&
        minBytes > 0 &&
        minBytes <= batch.bytes &&
        Number.isSafeInteger(cooldownMs) &&
        cooldownMs > 0,
    )
  }
  const wireBatch = {
    rows: batch.rows,
    bytes: batch.bytes,
    adaptive: op === 'read' && batch.adaptive ? true : undefined,
  }
  const ready = { version: protocolVersion, op, limits }
  const body = Buffer.from(JSON.stringify({ ...ready, batch: wireBatch, sheets, values }))
  check(body.length < 65536)
  return {
    body,
    batch,
    verify(frame: Frame) {
      check(frame.type === tag.ready && isDeepStrictEqual(control(frame.body), ready))
    },
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export function decode(bytes: Uint8Array) {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new ExcelizeError('PROTOCOL_ERROR')
  }
}

export function control(body: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(decode(body))
    check(typeof value === 'object' && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>
  } catch {
    throw new ExcelizeError('PROTOCOL_ERROR')
  }
}

function remoteError(body: Buffer): ExcelizeError {
  const { code, reason, sheetIndex, row, column } = control(body)
  check(reason === undefined || (isReason(reason) && code === reasons[reason]))
  check(reason !== 'ROWS' || row !== undefined)
  check(reason !== 'COLUMNS' || column !== undefined)
  check(
    code === 'LIMIT_EXCEEDED' ||
      code === 'FILE_INVALID' ||
      code === 'PROTOCOL_ERROR' ||
      code === 'IO_ERROR',
  )
  const position = (n: unknown, min: number, max: number) => {
    if (n === undefined) {
      return undefined
    }
    check(typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max)
    return n
  }
  return new ExcelizeError(
    code,
    {
      sheetIndex: position(sheetIndex, 0, 0xffffffff),
      row: position(row, 1, 0xffffffff),
      column: position(column, 1, 0xffffffff),
    },
    reason,
  )
}

// 长度和类型验证通过后才分配载荷。保留头部状态以支持任意管道分块。
export async function* frames(
  source: AsyncIterable<Uint8Array>,
  maxFrameBytes: number,
): AsyncGenerator<Frame> {
  const header = Buffer.alloc(5)
  let received = 0
  let body: Buffer | undefined
  let type = 0
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length;) {
      if (!body) {
        const take = Math.min(header.length - received, chunk.length - offset)
        header.set(chunk.subarray(offset, offset + take), received)
        received += take
        offset += take
        if (received < header.length) {
          continue
        }
        const size = header.readUInt32LE()
        type = header.readUInt8(4)
        check(
          size >= 1 &&
            size <= maxFrameBytes &&
            [tag.ready, tag.info, tag.rows, tag.ack, tag.file, tag.done, tag.error].some(
              (t) => t === type,
            ),
        )
        if (type === tag.ready || type === tag.error || type === tag.done) {
          check(size <= 65536)
        }
        if (type === tag.ack) {
          check(size === 1)
        }
        body = Buffer.allocUnsafe(size - 1)
        received = 0
      }
      const take = Math.min(body.length - received, chunk.length - offset)
      body.set(chunk.subarray(offset, offset + take), received)
      offset += take
      received += take
      if (received === body.length) {
        if (type === tag.error) {
          throw remoteError(body)
        }
        yield { type, body }
        received = 0
        body = undefined
      }
    }
  }
  check(!body && received === 0)
}
