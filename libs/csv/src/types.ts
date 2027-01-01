export type CsvOptions = {
  signal: AbortSignal
  timeoutMs: number
  /** 读取时返回原件位置并保留空行。首行为空时拒绝空表头。 */
  sourcePositions?: boolean
  limits: {
    maxBytes: number
    maxRows?: number
    maxColumns: number
    maxCells: number
    maxRecordBytes: number
    maxFieldBytes: number
  }
  batch: {
    targetBytes: number
    maxRows: number
    maxInFlightBytes: number
    adaptive?: { minBytes: number; maxBytes: number; cooldownMs: number }
  }
}

export type CsvSource = { firstLine: number; lastLine: number; fromByte: number; toByte: number }
export type CsvRow = {
  ordinal: number
  line: number
  fields: readonly string[]
  source?: CsvSource
}
export type CsvEvent =
  | { kind: 'header'; fields: readonly string[]; source?: CsvSource }
  | { kind: 'rows'; rows: readonly CsvRow[] }
export type CsvCell = string | number | boolean | bigint | null | undefined

export interface CsvPool {
  readCsv(source: AsyncIterable<Uint8Array>, options: CsvOptions): AsyncIterable<CsvEvent>

  writeCsv(
    headers: readonly string[],
    rows: AsyncIterable<readonly CsvCell[]>,
    options: CsvOptions,
  ): AsyncIterable<Uint8Array>
  close(): Promise<void>
}

export type CsvPoolOptions = {
  size: number
  maxQueue: number
  queueTimeoutMs: number
  shutdownTimeoutMs: number
  assetDir?: string
}

// 数值顺序是 WASM ABI 的一部分，追加或变更时同步更新协议版本。
export const reasons = [
  'PROTOCOL_ERROR',
  'INVALID_UTF8',
  'DUPLICATE_BOM',
  'CONTROL_CHARACTER',
  'BARE_QUOTE',
  'AFTER_QUOTE',
  'UNCLOSED_QUOTE',
  'EMPTY_FILE',
  'EMPTY_HEADER',
  'DUPLICATE_HEADER',
  'COLUMN_MISMATCH',
  'MAX_BYTES',
  'MAX_ROWS',
  'MAX_COLUMNS',
  'MAX_CELLS',
  'MAX_RECORD_BYTES',
  'MAX_FIELD_BYTES',
  'OVERFLOW',
  'UNSAFE_INTEGER',
  'INVALID_CELL',
] as const
export type CsvReason = (typeof reasons)[number]
export type CsvErrorCode =
  | 'FILE_INVALID'
  | 'LIMIT_EXCEEDED'
  | 'PROTOCOL_ERROR'
  | 'BINARY_MISSING'
  | 'QUEUE_FULL'
  | 'QUEUE_TIMEOUT'
  | 'CANCELLED'
  | 'PROCESS_CRASHED'
  | 'TIMEOUT'
  | 'SOURCE_ERROR'
  | 'POOL_CLOSED'
  | 'INVALID_CONFIG'

export class CsvError extends Error {
  readonly code: CsvErrorCode
  readonly reason?: CsvReason
  readonly line?: number
  readonly column?: number

  constructor(code: CsvErrorCode, reason?: CsvReason, line?: number, column?: number) {
    super(code)
    this.name = 'CsvError'
    this.code = code
    this.reason = reason
    this.line = line
    this.column = column
  }
}
