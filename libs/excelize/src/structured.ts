import type { Session } from './process.ts'
import {
  check,
  decode,
  type ExcelizeLimits,
  ExcelizeError,
  isXmlText,
  validName,
  within,
  type Batch,
  control,
  tag,
  type Frame,
} from './protocol.ts'

export interface StructuredCell {
  column: number
  visible: boolean
  formula: boolean
  type: 'n' | 's' | 'str' | 'inlineStr' | 'b' | 'd' | 'e'
  value: string
  formatId: number
  format: string
}
interface StructuredRow {
  line: number
  visible: boolean
  cells: StructuredCell[]
}
interface StructuredSheet {
  index: number
  name: string
  visible: boolean
  width: number
  date1904: boolean
  reviewRequired: boolean
  merges: [number, number, number, number][]
  rowCount: number
  sheetCount: number
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function descriptor(body: Buffer, index: number, limits: ExcelizeLimits): StructuredSheet {
  const s = control(body)
  check(s.index === index && validName(s.name) && s.name.trim())
  check(
    typeof s.visible === 'boolean' &&
      typeof s.date1904 === 'boolean' &&
      typeof s.reviewRequired === 'boolean',
  )
  check(
    integer(s.width, 0, limits.maxColumns) &&
      integer(s.sheetCount, index + 1, limits.maxSheets) &&
      integer(s.rowCount, 0, s.visible ? limits.maxRows : 0),
  )
  check(Array.isArray(s.merges))
  let area = 0
  for (const range of s.merges) {
    check(Array.isArray(range) && range.length === 4)
    const [x, y, right, bottom] = range
    check(
      integer(x, 1, s.width) &&
        integer(y, 1, limits.maxRows) &&
        integer(right, x, s.width) &&
        integer(bottom, y, limits.maxRows),
    )
    area += (right - x + 1) * (bottom - y + 1)
    within(area <= limits.maxCells)
  }
  return {
    index,
    name: s.name,
    visible: s.visible,
    width: s.width,
    date1904: s.date1904,
    reviewRequired: s.reviewRequired,
    merges: s.merges,
    rowCount: s.rowCount,
    sheetCount: s.sheetCount,
  }
}

function decodeRows(body: Buffer, sequence: number, batch: Batch): unknown[] {
  check(body.length > 4 && body.readUInt32LE() === sequence)
  let rows: unknown
  try {
    rows = JSON.parse(decode(body.subarray(4)))
  } catch {
    throw new ExcelizeError('PROTOCOL_ERROR')
  }
  check(
    Array.isArray(rows) &&
      rows.length > 0 &&
      rows.length <= batch.rows &&
      (rows.length === 1 || body.length - 6 <= batch.bytes),
  )
  return rows
}

function validateRow(
  entry: unknown,
  sheet: StructuredSheet,
  previous: number,
  limits: ExcelizeLimits,
): asserts entry is StructuredRow {
  check(entry !== null && typeof entry === 'object')
  const row = entry as Record<string, unknown>
  check(
    integer(row.line, previous + 1, limits.maxRows) &&
      typeof row.visible === 'boolean' &&
      Array.isArray(row.cells) &&
      row.cells.length <= sheet.width,
  )
  let column = 0
  for (const item of row.cells) {
    check(item !== null && typeof item === 'object')
    const c = item as Record<string, unknown>
    check(
      integer(c.column, column + 1, sheet.width) &&
        typeof c.visible === 'boolean' &&
        typeof c.formula === 'boolean',
    )
    check(
      typeof c.type === 'string' &&
        ['n', 's', 'str', 'inlineStr', 'b', 'd', 'e'].includes(c.type) &&
        integer(c.formatId, 0, 65535),
    )
    check(
      typeof c.format === 'string' &&
        Buffer.byteLength(c.format) <= 1024 &&
        isXmlText(c.format) &&
        (c.formatId < 164 || c.format),
    )
    check(typeof c.value === 'string' && c.value.length <= 32767 && isXmlText(c.value))
    check(!c.value || (row.visible && c.visible && !c.formula && c.type !== 'e'))
    column = c.column
  }
}

export async function* structuredBatches(
  session: Pick<Session, 'send' | 'receive'>,
  first: Frame,
  limits: ExcelizeLimits,
  batch: Batch,
) {
  let frame = first
  let index = 0
  let sequence = 0
  let cells = 0
  let output = 0
  let book: StructuredSheet | undefined
  const names = new Set<string>()
  while (frame.type === tag.info) {
    output += frame.body.length
    within(output <= limits.maxOutputBytes)
    const sheet = descriptor(frame.body, index++, limits)
    book ??= sheet
    check(
      book.sheetCount === sheet.sheetCount &&
        book.date1904 === sheet.date1904 &&
        !names.has(sheet.name.toLowerCase()),
    )
    names.add(sheet.name.toLowerCase())
    let previous = 0
    let remaining = sheet.rowCount
    // 空表和隐藏表也须交付可见性与复核标志。
    if (!remaining) {
      yield { sheet, rows: [] as StructuredRow[] }
    }
    while (remaining > 0) {
      // oxlint-disable-next-line no-await-in-loop -- 每次只消费已获额度的一批行
      frame = await session.receive()
      check(frame.type === tag.rows)
      output += frame.body.length
      within(output <= limits.maxOutputBytes)
      const raw = decodeRows(frame.body, ++sequence, batch)
      const rows: StructuredRow[] = []
      remaining -= raw.length
      check(remaining >= 0)
      for (const row of raw) {
        validateRow(row, sheet, previous, limits)
        cells += (row.line - previous) * sheet.width
        within(cells <= limits.maxCells)
        previous = row.line
        rows.push(row)
      }
      yield { sheet, rows }
      // oxlint-disable-next-line no-await-in-loop -- 消费者继续拉取时才确认
      await session.send(tag.ack)
    }
    // oxlint-disable-next-line no-await-in-loop -- 下一张表或成功终帧
    frame = await session.receive()
  }
  check(book && index === book.sheetCount && frame.type === tag.done)
  return frame.body
}
