// 只约定两个消费方用到的协议，包的实现和资产完全由生成注册表选择。
type Parse = (
  bytes: Uint8Array,
  signal: AbortSignal,
) => Promise<{ body: string; sourceMap: unknown }>
type Fields = readonly string[]
type Source = AsyncIterable<Uint8Array>
type RecordLimits = {
  maxCells: number
  maxColumns: number
  maxRows?: number
  maxRecordBytes: number
  maxFieldBytes: number
}
export type CsvOptions = {
  signal: AbortSignal
  timeoutMs: number
  limits: RecordLimits & { maxBytes: number }
  batch: { targetBytes: number; maxRows: number; maxInFlightBytes: number }
}
type Row = { line: number; fields: Fields }
type CsvEvent =
  | { kind: 'header'; fields: Fields }
  | { kind: 'rows'; rows: readonly (Row & { ordinal: number })[] }
export interface TablePool {
  parse: Parse
  close(): Promise<void>
  readCsv(source: Source, options: CsvOptions): AsyncIterable<CsvEvent>
  writeCsv(headers: Fields, rows: AsyncIterable<Fields>, options: CsvOptions): Source
}
export interface SheetLimits {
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
}
type SheetOptions = { signal: AbortSignal; limits: SheetLimits }
type Sheet = {
  name: string
  columns: readonly { header: string }[]
  rows: Iterable<Fields> | AsyncIterable<Fields>
}
export interface TableComponents {
  csv?: { open(size: number): Promise<TablePool> }
  xlsx?: {
    parse: Parse
    check(signal: AbortSignal): Promise<void>
    reason(
      error: unknown,
      policy: Pick<SheetLimits, 'maxUnzipBytes' | 'maxColumns' | 'maxSheets' | 'maxCells'>,
    ): string | undefined
    readRows(
      source: Source,
      options: SheetOptions & { sheet: { index: number }; values: 'display' },
    ): AsyncIterable<{ sheet: { name: string }; rows: readonly Row[] }>
    writeRows(
      options: SheetOptions & {
        sheets: readonly Sheet[]
        output: { write: (bytes: Uint8Array, signal: AbortSignal) => Promise<void> }
      },
    ): Promise<{ bytes: number }>
  }
}
