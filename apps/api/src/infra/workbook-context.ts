import * as BigDecimal from 'effect/BigDecimal'

import { readStructuredRows, type StructuredCell } from './spreadsheet.ts'

const maxBytes = 16 << 20
const limits = {
  maxInputBytes: maxBytes,
  maxOutputBytes: 64 << 20,
  maxUnzipBytes: 64 << 20,
  maxTempBytes: 144 << 20,
  maxRows: 1048576,
  maxColumns: 16384,
  maxCells: 750000,
  maxSheets: 128,
  maxFrameBytes: 16 << 20,
  timeoutMs: 60000,
  memoryBytes: 256 << 20,
  cpu: 1,
  maxProcesses: 2,
  maxQueue: 2,
  queueTimeoutMs: 2000,
}
const day = 86400000n
const uncertain = { text: '', review: true }

// Excel 的日期是无时区的日序数。时间按毫秒取半偶，拒绝 1900 年系统中虚构的闰日。
function serialDate(value: BigDecimal.BigDecimal, date1904: boolean) {
  const ms = BigDecimal.round(BigDecimal.multiply(value, BigDecimal.fromBigInt(day)), {
    scale: 0,
    mode: 'half-even',
  })
  const total = BigDecimal.scale(ms, 0).value
  const days = total / day
  if (total < 0n || days > 2958465n || (!date1904 && days === 60n)) {
    return uncertain
  }
  const time = Temporal.PlainTime.from('00:00').add({ milliseconds: Number(total % day) })
  const clock = time.toString({ smallestUnit: time.millisecond ? 'millisecond' : 'second' })
  if (!days) {
    return { text: clock, review: false }
  }
  const epoch = date1904 ? '1904-01-01' : days < 60n ? '1899-12-31' : '1899-12-30'
  const date = Temporal.PlainDate.from(epoch).add({ days: Number(days) })
  if (date.year > 9999) {
    return uncertain
  }
  return { text: date.toString() + 'T' + clock, review: false }
}

function numeric(cell: StructuredCell, date1904: boolean) {
  const { value, format, formatId } = cell
  // 限制指数和尾数，避免极小的输入展开为无界十进制。普通编号和金额逐字保留。
  if (value.length > 512 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/u.test(value)) {
    return uncertain
  }
  if (format ? /^(?:General|0|#,##0)$/iu.test(format) : [0, 1, 3].includes(formatId)) {
    return { text: value, review: false }
  }
  if (format ? /^0(?:\.0+)?%$/u.test(format) : formatId === 9 || formatId === 10) {
    const percent = BigDecimal.multiply(
      BigDecimal.fromStringUnsafe(value),
      BigDecimal.fromBigInt(100n),
    )
    return { text: BigDecimal.format(percent) + '%', review: false }
  }
  if (
    format
      ? /^(?:[ymdhs年月日时分秒:/ .-]|am\/pm)+$/iu.test(format) && /[ydhs]/iu.test(format)
      : (formatId >= 14 && formatId <= 22) || formatId === 45 || formatId === 47
  ) {
    return serialDate(BigDecimal.fromStringUnsafe(value), date1904)
  }
  // 复杂格式可能隐去某些分支或只显示字面量，无法确定可见时不返回底层值。
  if (
    format &&
    (!/[0#?]/u.test(format.replaceAll(/"[^"]*"|\\./gu, '')) || /[;[\]]/u.test(format))
  ) {
    return uncertain
  }
  return { text: value, review: true }
}

function cellText(cell: StructuredCell, date1904: boolean) {
  const { value, format, type } = cell
  if (!cell.visible || cell.formula || type === 'e') {
    return uncertain
  }
  if (!value) {
    return { text: '', review: false }
  }
  if (format && (format.includes(';') || !format.replaceAll(/\s|""/gu, ''))) {
    return uncertain
  }
  switch (type) {
    case 's':
    case 'inlineStr':
    case 'str':
      return {
        text: value.replaceAll(/\r\n?/gu, '\n'),
        review: !!format && !/^(?:General|@)$/iu.test(format),
      }
    case 'b':
      return value === '1' || value === '0'
        ? { text: value === '1' ? 'True' : 'False', review: false }
        : uncertain
    case 'd': {
      if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d+)?Z?)?$/u.test(value)) {
        return uncertain
      }
      Temporal.PlainDateTime.from(value.replace(/Z$/u, ''))
      return { text: value, review: false }
    }
    case 'n':
      return numeric(cell, date1904)
  }
}

function quote(value: string) {
  return /["\t\n]/u.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
}

interface Region {
  kind: 'cells'
  role: 'table' | 'caption' | 'footnote'
  sheet: string
  firstLine: number
  lastLine: number
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
  reviewRequired?: boolean
}

export async function parseWorkbook(bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!bytes.length || bytes.length > maxBytes) {
    throw new Error('Excel 文件大小无效')
  }
  async function* input() {
    yield bytes
  }
  const regions: Region[] = []
  const parts: string[] = []
  let size = 0
  let line = 1
  let reviewRequired = false
  for await (const { sheet, rows } of readStructuredRows(input(), {
    signal,
    limits,
    batch: { rows: 512, bytes: 512 << 10 },
  })) {
    signal.throwIfAborted()
    reviewRequired ||= sheet.reviewRequired || !sheet.visible
    if (!sheet.visible) {
      continue
    }
    const caption =
      rows[0]?.line === 1 &&
      sheet.width > 1 &&
      sheet.merges.some(
        ([x, y, right, bottom]) => x === 1 && y === 1 && right === sheet.width && bottom === 1,
      )
    for (const row of rows) {
      if (!row.visible) {
        reviewRequired = true
        continue
      }
      const values = Array<string>(sheet.width).fill('')
      let review = false
      for (const cell of row.cells) {
        const result = cellText(cell, sheet.date1904)
        review ||= result.review
        values[cell.column - 1] = result.text
      }
      reviewRequired ||= review
      const first = values.find((value) => value.trim())?.trim()
      if (!first) {
        continue
      }
      const footnote =
        /^(?:注[:：\d]|(?:备注|附注)(?:\s|[:：]|$)|单位[：:]|[*†‡]|notes?:|units?:)/iu.test(first)
      const title =
        caption &&
        row.line === 1 &&
        !!values[0] &&
        ['s', 'inlineStr', 'str'].includes(row.cells[0]!.type)
      const text = values.map(quote).join('\t')
      const firstLine = line
      for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
        line++
      }
      size += Buffer.byteLength(text) + Number(parts.length > 0)
      if (size > maxBytes || line > 500000 || regions.length >= 65536) {
        throw new Error('Excel 正文或位置映射超限')
      }
      parts.push(text)
      regions.push({
        kind: 'cells',
        sheet: sheet.name,
        startRow: row.line,
        endRow: row.line,
        startColumn: 1,
        endColumn: sheet.width,
        firstLine,
        lastLine: line,
        role: footnote ? 'footnote' : title ? 'caption' : 'table',
        ...((review || footnote) && { reviewRequired: true }),
      })
      line++
    }
  }
  signal.throwIfAborted()
  if (!parts.length) {
    throw new Error('Excel 工作簿没有可用正文')
  }
  return {
    body: parts.join('\n'),
    sourceMap: {
      version: 1,
      format: 'xlsx',
      parserVersion: 'go-excelize-v3',
      reviewRequired,
      regions,
    } as const,
  }
}
