import { stringify } from 'csv-stringify/sync'

type CsvCell = string | number | boolean | bigint | null | undefined

/**
 * 公式注入中和：`=`, `+`, `-`, `@` 及带前导空白/控制符的公式单元格前置单引号。
 * RFC 4180 的引号包裹与换行拼接交由 `csv-stringify/sync` 完成。
 */
function neutralizeCsvCell(raw: CsvCell): string {
  const str = raw == null ? '' : String(raw)
  return /^[\t\r\n ]*[=+\-@]/.test(str) ? `'${str}` : str
}

export function buildUtf8BomCsv(
  headers: readonly string[],
  rows: ReadonlyArray<readonly CsvCell[]>,
): Uint8Array {
  const records = [headers.map(neutralizeCsvCell), ...rows.map((row) => row.map(neutralizeCsvCell))]
  // `record_delimiter` 固定 CRLF，`eof` 默认 true 自动补齐末行换行；BOM 单独前置
  const body = stringify(records, { record_delimiter: '\r\n' })
  // 使用标准 `TextEncoder` 返回 `Uint8Array`，避免纯核心依赖 Node 全局 `Buffer`
  return new TextEncoder().encode(`\uFEFF${body}`)
}
