import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, createInflateRaw } from 'node:zlib'

import { CsvError, parse as parseCsvStream } from 'csv-parse'
import { init, type Border, type Style } from 'excelize-wasm'
import { SaxesParser } from 'saxes'
import stringWidth from 'string-width'

import { appError, isAppErrorLike } from '#shared/errors'

/** 表格单元格允许的原始值类型 */
type CellValue = string | number | boolean | null | undefined

/** 解析后的表格数据（首行为表头） */
export interface SpreadsheetData {
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly string[]>
  readonly rowNumbers?: readonly number[]
}

interface StyledXlsxSheet {
  readonly sheetName?: string
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly CellValue[]>
  /** OpenXML 字符串单元格保留原文，供文件重新导入。 */
  readonly preserveText?: boolean
}

export interface BuildStyledXlsxParams extends StyledXlsxSheet {
  readonly additionalSheets?: readonly (StyledXlsxSheet & { readonly sheetName: string })[]
}

export interface ParseSpreadsheetBufferParams {
  readonly buffer: Uint8Array
  readonly filename: string
  readonly mimeType?: string | null
  readonly includeRowNumbers?: boolean
  /** 可选覆盖文件字节上限（主要供测试与特殊导入场景使用） */
  readonly maxBytes?: number
  /** 可选覆盖最大列数上限 */
  readonly maxColumns?: number
  /** 可选覆盖最大数据行数上限 */
  readonly maxRows?: number
  /** 可选覆盖最大单元格总数上限 */
  readonly maxCells?: number
}

type ExcelizeModule = Awaited<ReturnType<typeof init>>

/** 表格文件字节上限（20 MiB），在解析入口即拒绝超大缓冲区 */
const MAX_SPREADSHEET_BYTES = 20 * 1024 * 1024
/** 单表最大列数，防止超宽表在补齐空单元格时撑爆内存 */
const MAX_SPREADSHEET_COLUMNS = 256
/** 单表最大数据行数（不含表头） */
const MAX_SPREADSHEET_ROWS = 50_000
/** 单表最大单元格总数（列 × 行），防止列多行多组合在补齐时触发 OOM */
const MAX_SPREADSHEET_CELLS = 500_000

/** 解析阶段实际生效的安全上限（默认值与可选覆盖合并后） */
interface SpreadsheetLimits {
  readonly maxBytes: number
  readonly maxColumns: number
  readonly maxRows: number
  readonly maxCells: number
}

function resolveSpreadsheetLimits(params: ParseSpreadsheetBufferParams): SpreadsheetLimits {
  return {
    maxBytes: params.maxBytes ?? MAX_SPREADSHEET_BYTES,
    maxColumns: params.maxColumns ?? MAX_SPREADSHEET_COLUMNS,
    maxRows: params.maxRows ?? MAX_SPREADSHEET_ROWS,
    maxCells: params.maxCells ?? MAX_SPREADSHEET_CELLS,
  }
}

/** 单个 XML 解压内存上限（20 MiB），防御压缩炸弹 */
const MAX_UNCOMPRESSED_XML_BYTES = 20 * 1024 * 1024
/** 整个工作簿解压后总上限（40 MiB），防御压缩炸弹 */
const MAX_TOTAL_UNCOMPRESSED_BYTES = 40 * 1024 * 1024
const MAX_XLSX_ZIP_ENTRIES = 1024
const MAX_XLSX_WORKSHEETS = 64

const DEFAULT_SHEET_NAME = 'Sheet1'

const THIN_SLATE_BORDERS: Border[] = [
  { Type: 'left', Color: '#CBD5E1', Style: 1 },
  { Type: 'right', Color: '#CBD5E1', Style: 1 },
  { Type: 'top', Color: '#CBD5E1', Style: 1 },
  { Type: 'bottom', Color: '#CBD5E1', Style: 1 },
]

const HEADER_STYLE: Style = {
  Font: { Bold: true, Family: 'Calibri', Size: 11 },
  Fill: { Type: 'pattern', Color: ['#EEF2FF'], Pattern: 1 },
  Border: THIN_SLATE_BORDERS,
  Alignment: { Vertical: 'center' },
}

/** `NumFmt: 49` 对应 Excel 内置 `@` 文本格式，避免长数字被转成科学计数法 */
const DATA_STYLE: Style = {
  NumFmt: 49,
  Font: { Family: 'Calibri', Size: 11 },
  Border: THIN_SLATE_BORDERS,
  Alignment: { Vertical: 'center' },
}

let excelizePromise: Promise<ExcelizeModule> | undefined

/** 懒加载并缓存 `excelize-wasm` 单例，初始化失败时清空缓存以允许后续重试 */
function loadExcelize(): Promise<ExcelizeModule> {
  if (!excelizePromise) {
    const wasmPath = fileURLToPath(import.meta.resolve('excelize-wasm/excelize.wasm.gz'))
    excelizePromise = init(wasmPath).catch((cause: unknown) => {
      excelizePromise = undefined
      throw appError('INTERNAL_SERVER_ERROR', undefined, {
        why: 'Excel WASM 引擎初始化失败',
        cause,
      })
    })
  }
  return excelizePromise
}

function assertNoExcelizeError(error: string | null | undefined, operation: string): void {
  if (error) {
    throw appError('INTERNAL_SERVER_ERROR', undefined, {
      why: `${operation}失败：${error}`,
    })
  }
}

/** 中和电子表格公式注入：公式前缀字符前补单引号，强制按文本处理 */
function neutralizeFormula(value: string): string {
  return /^\s*[=+\-@]/.test(value) ? `'${value}` : value
}

function formatCellText(value: CellValue, preserveText?: boolean): string {
  if (value == null) {
    return ''
  }
  if (typeof value === 'string') {
    return preserveText ? value : neutralizeFormula(value)
  }
  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE'
  }
  return Number.isFinite(value) ? String(value) : ''
}

function sanitizeSheetName(name: string | undefined): string {
  if (!name) {
    return DEFAULT_SHEET_NAME
  }
  const cleaned = name
    .replaceAll('\\', '')
    .replaceAll('/', '')
    .replaceAll('[', '')
    .replaceAll(']', '')
    .replaceAll(':', '')
    .replaceAll('*', '')
    .replaceAll('?', '')
    .slice(0, 31)
    .trim()
  return cleaned.length > 0 ? cleaned : DEFAULT_SHEET_NAME
}

/**
 * 基于 `excelize-wasm` 构建带样式的 OpenXML `.xlsx` 文件：
 * 表头加粗 + 浅色底 + 细边框 + 垂直居中，冻结首行，按 CJK 显示宽度自适应列宽；
 * 数据单元格统一按文本写入并应用 `@` 格式，避免 18 位 ID / 手机号被科学计数法改写。
 */
export async function buildStyledXlsx(params: BuildStyledXlsxParams): Promise<Uint8Array> {
  const sheetName = sanitizeSheetName(params.sheetName)
  const excelize = await loadExcelize()

  const file = excelize.NewFile()
  assertNoExcelizeError(file.error, '创建 Excel 工作簿')

  if (sheetName !== DEFAULT_SHEET_NAME) {
    assertNoExcelizeError(file.SetSheetName(DEFAULT_SHEET_NAME, sheetName).error, '重命名工作表')
  }

  writeStyledSheet(excelize, file, sheetName, params)
  for (const sheet of params.additionalSheets ?? []) {
    const name = sanitizeSheetName(sheet.sheetName)
    assertNoExcelizeError(file.NewSheet(name).error, '新增工作表')
    writeStyledSheet(excelize, file, name, sheet)
  }

  const written = file.WriteToBuffer()
  assertNoExcelizeError(written.error, '序列化 Excel 缓冲区')
  if (!(written.buffer instanceof Uint8Array)) {
    throw appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'Excel 序列化结果不是有效的二进制缓冲区',
    })
  }
  return written.buffer
}

function writeStyledSheet(
  excelize: ExcelizeModule,
  file: ReturnType<ExcelizeModule['NewFile']>,
  sheetName: string,
  { headers, rows, preserveText }: StyledXlsxSheet,
) {
  const headerStyle = file.NewStyle(HEADER_STYLE)
  assertNoExcelizeError(headerStyle.error, '创建表头样式')
  const dataStyle = file.NewStyle(DATA_STYLE)
  assertNoExcelizeError(dataStyle.error, '创建数据单元格样式')

  if (headers.length > 0) {
    assertNoExcelizeError(file.SetSheetRow(sheetName, 'A1', [...headers]).error, '写入表头行')
  }

  const maxColumnWidth = 48
  const columnPadding = 2
  const columnWidths = headers.map((header) => stringWidth(header))
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    assertNoExcelizeError(
      file.SetSheetRow(
        sheetName,
        `A${rowIndex + 2}`,
        row.map((cell, index) => {
          const previous = columnWidths[index]
          if (previous !== undefined && previous < maxColumnWidth - columnPadding) {
            columnWidths[index] = Math.max(previous, stringWidth(String(cell ?? '')))
          }
          return formatCellText(cell, preserveText)
        }),
      ).error,
      '写入数据行',
    )
  }

  if (headers.length > 0) {
    const columnNames = headers.map((_, index) => {
      const { col, error } = excelize.ColumnNumberToName(index + 1)
      assertNoExcelizeError(error, '转换 Excel 列名')
      return col
    })
    const lastColumn = columnNames[columnNames.length - 1]!
    assertNoExcelizeError(
      file.SetCellStyle(sheetName, 'A1', `${lastColumn}1`, headerStyle.style).error,
      '设置表头样式',
    )

    if (rows.length > 0) {
      assertNoExcelizeError(
        file.SetCellStyle(sheetName, 'A2', `${lastColumn}${rows.length + 1}`, dataStyle.style)
          .error,
        '设置数据区样式',
      )
    }

    for (let columnIndex = 0; columnIndex < headers.length; columnIndex += 1) {
      const col = columnNames[columnIndex]!
      const width = Math.min(
        maxColumnWidth,
        Math.max(12, columnWidths[columnIndex]! + columnPadding),
      )
      assertNoExcelizeError(file.SetColWidth(sheetName, col, col, width).error, '设置列宽')
    }
  }

  assertNoExcelizeError(
    file.SetPanes(sheetName, {
      Freeze: true,
      YSplit: 1,
      TopLeftCell: 'A2',
      ActivePane: 'bottomLeft',
    }).error,
    '冻结首行',
  )
}

function isZipBuffer(buffer: Uint8Array): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  )
}

function decodeUtf8(bytes: Uint8Array): string {
  let text: string
  try {
    // `fatal: true` 拒绝非法字节序列，避免 GBK/GB18030 文件静默解码为 `\uFFFD` 造成数据损坏
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw appError(
        'UNPROCESSABLE_ENTITY',
        { reason: 'CSV 文件不是有效的 UTF-8 编码，请另存为 UTF-8 后重试' },
        { cause },
      )
    }
    throw appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '解码 CSV 文本失败',
      cause,
    })
  }
  // 合法 UTF-8 的二进制内容同样可能伪装成 CSV，额外拒绝 NUL 等非法控制字节
  for (const byte of bytes) {
    if (byte === 0x00 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)) {
      throw appError('UNPROCESSABLE_ENTITY', {
        reason: 'CSV 文件包含 NUL 等非法二进制字节，请确认文件未损坏',
      })
    }
  }
  return text
}

const CELL_REFERENCE = /^([A-Za-z]+)([1-9]\d*)$/

function invalidWorksheetXml(): never {
  throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel 工作表 XML 结构无效或已损坏' })
}

/** 流式读取标记，支持命名空间、单引号和隐式行列。 */
function worksheetBudget(
  limits: SpreadsheetLimits,
  onWorksheet: () => void,
  onRelationship: (target: string) => void,
  onSheetDeclaration: () => void,
  chargeCells: (cells: number) => void,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parser = new SaxesParser({ xmlns: true })
  let worksheet = false
  let workbook = false
  let rootSeen = false
  let relationships = false
  let row = 0
  let column = 0
  let maxRow = 0
  let maxColumn = 0
  let billedCells = 0

  let physicalRows = 0
  let physicalColumns = 0

  function readCellPosition(ref: string) {
    const parts = CELL_REFERENCE.exec(ref)
    if (!parts?.[1] || !parts[2]) {
      invalidWorksheetXml()
    }
    let col = 0
    for (const letter of parts[1].toUpperCase()) {
      col = col * 26 + letter.charCodeAt(0) - 64
    }
    const line = Number(parts[2])
    maxColumn = Math.max(maxColumn, col)
    maxRow = Math.max(maxRow, line)
    return col
  }

  function countPosition(name: string, ref: string | undefined) {
    if (name === 'row') {
      // Excelize 可能将重复或倒序行的单元格合并到同一行，不能在这里重置列预算。
      if (ref !== undefined && (!/^[1-9]\d*$/.test(ref) || Number(ref) <= row)) {
        invalidWorksheetXml()
      }
      physicalRows += 1
      physicalColumns = 0
      row = ref === undefined ? row + 1 : Number(ref)
      column = 0
      maxRow = Math.max(maxRow, row, physicalRows)
    } else if (name === 'c') {
      physicalColumns += 1
      column = Math.max(column + 1, ref === undefined ? 0 : readCellPosition(ref))
      maxColumn = Math.max(maxColumn, column, physicalColumns)
    } else if (name === 'dimension' && ref !== undefined) {
      const [start, end, extra] = ref.split(':', 3)
      if (!start || extra !== undefined) {
        invalidWorksheetXml()
      }
      readCellPosition(start)
      if (end !== undefined) {
        readCellPosition(end)
      }
    }
    assertSpreadsheetBounds(maxColumn, Math.max(0, maxRow - 1), maxColumn, limits)
    const cells = maxColumn * maxRow
    if (cells > billedCells) {
      chargeCells(cells - billedCells)
      billedCells = cells
    }
  }

  parser.on('error', invalidWorksheetXml)
  parser.on('doctype', invalidWorksheetXml)
  parser.on('opentag', (tag) => {
    const name = tag.local
    if (!rootSeen) {
      rootSeen = true
      worksheet = name === 'worksheet'
      workbook = name === 'workbook'
      relationships = name === 'Relationships'
      if (worksheet) {
        onWorksheet()
      }
    }
    if (workbook && name === 'sheet') {
      onSheetDeclaration()
    }
    const relationship = relationships && name === 'Relationship'
    if (!relationship && !(worksheet && (name === 'row' || name === 'c' || name === 'dimension'))) {
      return
    }

    const coordinateKey = name === 'dimension' ? 'ref' : 'r'
    let coordinate: string | undefined
    const attrs = relationship ? new Map<string, string>() : undefined
    for (const { local, uri, value } of Object.values(tag.attributes)) {
      // Go 按属性本地名读取坐标，不能跳过同名的 xmlns:r 或 xmlns:ref。
      if (uri === 'http://www.w3.org/2000/xmlns/') {
        if (!attrs && local === coordinateKey) {
          invalidWorksheetXml()
        }
        continue
      }
      if (attrs) {
        if (attrs.has(local)) {
          invalidWorksheetXml()
        }
        attrs.set(local, value)
      } else if (local === coordinateKey) {
        if (coordinate !== undefined) {
          invalidWorksheetXml()
        }
        coordinate = value
      }
    }
    if (attrs) {
      if (attrs.get('Type')?.endsWith('/worksheet')) {
        const target = attrs.get('Target')
        if (!target || attrs.get('TargetMode') === 'External') {
          invalidWorksheetXml()
        }
        onRelationship(target)
      }
    } else {
      countPosition(name, coordinate)
    }
  })
  return (chunk: Uint8Array, final: boolean) => {
    parser.write(decoder.decode(chunk, { stream: !final }))
    if (final) {
      parser.close()
    }
  }
}

function invalidZip(): never {
  throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel ZIP 目录或条目无效' })
}

interface XlsxEntry {
  readonly part: string
  readonly method: number
  readonly crc: number
  readonly size: number
  readonly start: number
  readonly bytes: Buffer
  readonly end: number
}

/** 与 Go archive/zip 一样从末尾定位 EOCD，仅接受单卷、无前缀且目录紧邻结束记录的归档。 */
function xlsxDirectory(zip: Buffer) {
  const end = zip.lastIndexOf('PK\x05\x06', zip.length - 22)
  if (
    end < 0 ||
    end + 22 + zip.readUInt16LE(end + 20) !== zip.length ||
    zip.readUInt32LE(end + 4) !== 0
  ) {
    invalidZip()
  }
  let count = zip.readUInt16LE(end + 10)
  let size = zip.readUInt32LE(end + 12)
  let offset = zip.readUInt32LE(end + 16)
  let directoryEnd = end
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = end - 20
    const record = locator - 56
    if (
      record < 0 ||
      zip.readUInt32LE(locator) !== 0x07064b50 ||
      zip.readUInt32LE(locator + 4) !== 0 ||
      zip.readBigUInt64LE(locator + 8) !== BigInt(record) ||
      zip.readUInt32LE(locator + 16) !== 1 ||
      zip.readUInt32LE(record) !== 0x06064b50 ||
      zip.readBigUInt64LE(record + 4) !== 44n ||
      zip.readBigUInt64LE(record + 16) !== 0n ||
      zip.readBigUInt64LE(record + 24) !== zip.readBigUInt64LE(record + 32)
    ) {
      invalidZip()
    }
    const field = (at: number, original: number, sentinel: number) => {
      const value = Number(zip.readBigUInt64LE(record + at))
      if (original !== sentinel && original !== value) {
        invalidZip()
      }
      return value
    }
    count = field(32, count, 0xffff)
    size = field(40, size, 0xffffffff)
    offset = field(48, offset, 0xffffffff)
    directoryEnd = record
  }
  const diskCount = zip.readUInt16LE(end + 8)
  if (
    (diskCount !== count && !(directoryEnd !== end && diskCount === 0xffff)) ||
    !count ||
    offset + size !== directoryEnd
  ) {
    invalidZip()
  }
  if (count > MAX_XLSX_ZIP_ENTRIES) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `Excel ZIP 条目数量超过上限 ${MAX_XLSX_ZIP_ENTRIES} 个`,
    })
  }
  return { offset, count, directoryEnd }
}

/** ZIP64 扩展中只有对应 32 位字段为占位值时才读取，顺序为原始大小、压缩大小、本地头偏移。 */
function zipFields(extra: Buffer, size: number, packed: number, offset = 0) {
  const zip64 = size === 0xffffffff || packed === 0xffffffff
  const needsExtra = zip64 || offset === 0xffffffff
  let found = false
  for (let at = 0; at < extra.length;) {
    const id = extra.readUInt16LE(at)
    const end = at + 4 + extra.readUInt16LE(at + 2)
    if (end > extra.length) {
      invalidZip()
    }
    if (id === 1) {
      if (found || !needsExtra) {
        invalidZip()
      }
      found = true
      let cursor = at + 4
      const read = (value: number) => {
        if (value !== 0xffffffff) {
          return value
        }
        const result = Number(extra.readBigUInt64LE(cursor))
        cursor += 8
        return result
      }
      size = read(size)
      packed = read(packed)
      offset = read(offset)
      if (cursor !== end) {
        invalidZip()
      }
    }
    at = end
  }
  if (needsExtra && !found) {
    invalidZip()
  }
  return { size, packed, offset, zip64 }
}

function xlsxEntries(zip: Buffer) {
  const { offset, count, directoryEnd } = xlsxDirectory(zip)
  const names = new Set<string>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const entries: XlsxEntry[] = []
  let at = offset
  for (let index = 0; index < count; index++) {
    if (
      at + 46 > directoryEnd ||
      zip.readUInt32LE(at) !== 0x02014b50 ||
      zip.readUInt16LE(at + 34) !== 0
    ) {
      invalidZip()
    }
    const flags = zip.readUInt16LE(at + 8)
    const method = zip.readUInt16LE(at + 10)
    const crc = zip.readUInt32LE(at + 16)
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28)
    const extraEnd = nameEnd + zip.readUInt16LE(at + 30)
    const next = extraEnd + zip.readUInt16LE(at + 32)
    if (next > directoryEnd || (flags & ~0x080e) !== 0 || (method !== 0 && method !== 8)) {
      invalidZip()
    }
    const name = zip.subarray(at + 46, nameEnd)
    const part = posix.normalize(decoder.decode(name).replace(/^\/+/, ''))
    const key = part.toLowerCase()
    if (!name.length || name.includes(0) || name.includes('\\') || names.has(key)) {
      invalidZip()
    }
    names.add(key)
    const central = zipFields(
      zip.subarray(nameEnd, extraEnd),
      zip.readUInt32LE(at + 24),
      zip.readUInt32LE(at + 20),
      zip.readUInt32LE(at + 42),
    )
    const start = central.offset
    if (
      start + 30 > offset ||
      zip.readUInt32LE(start) !== 0x04034b50 ||
      zip.readUInt16LE(start + 6) !== flags ||
      zip.readUInt16LE(start + 8) !== method ||
      zip.readUInt16LE(start + 26) !== name.length ||
      !zip.subarray(start + 30, start + 30 + name.length).equals(name)
    ) {
      invalidZip()
    }
    const localExtra = start + 30 + name.length
    const data = localExtra + zip.readUInt16LE(start + 28)
    let end = data + central.packed
    if (end > offset || (method === 0 && central.size !== central.packed)) {
      invalidZip()
    }
    const local = zipFields(
      zip.subarray(localExtra, data),
      zip.readUInt32LE(start + 22),
      zip.readUInt32LE(start + 18),
    )
    // 流式写入可在本地头留零值，实际 CRC 和大小必须由紧随数据的描述符确认。
    const descriptor = (flags & 8) !== 0
    const matches = (value: number, expected: number) =>
      value === expected || (descriptor && value === 0)
    if (
      !matches(zip.readUInt32LE(start + 14), crc) ||
      !matches(local.size, central.size) ||
      !matches(local.packed, central.packed)
    ) {
      invalidZip()
    }
    const bytes = zip.subarray(data, end)
    if (descriptor) {
      if (zip.readUInt32LE(end) === 0x08074b50) {
        end += 4
      }
      const wide = central.zip64 || local.zip64
      const readSize = (at: number) =>
        wide ? Number(zip.readBigUInt64LE(at)) : zip.readUInt32LE(at)
      if (
        zip.readUInt32LE(end) !== crc ||
        readSize(end + 4) !== central.packed ||
        readSize(end + (wide ? 12 : 8)) !== central.size
      ) {
        invalidZip()
      }
      end += wide ? 20 : 12
    }
    entries.push({ part, method, crc, size: central.size, start, bytes, end })
    at = next
  }
  if (at !== directoryEnd) {
    invalidZip()
  }
  // 所有本地记录必须恰好覆盖中央目录之前的区间，排除隐藏条目、空洞与嵌套本地头。
  entries.sort((a, b) => a.start - b.start)
  if (
    entries.some((entry, i) => entry.start !== (entries[i - 1]?.end ?? 0)) ||
    entries.at(-1)?.end !== offset
  ) {
    throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel ZIP 条目区间重叠或不连续' })
  }
  return entries
}

/** 流式校验 ZIP 字节与工作表坐标预算，在 Excelize 分配稀疏表之前中断。 */
async function assertXlsxBoundsBeforeExpand(
  buffer: Buffer,
  limits: SpreadsheetLimits,
): Promise<void> {
  let totalUncompressed = 0
  let declaredSheets = 0
  let totalCells = 0
  // 保留单张表的表头空间，其余行列展开成本由所有工作表共享。
  const maxWorkbookCells = limits.maxCells + limits.maxColumns
  const worksheetParts = new Set<string>()
  const worksheetTargets = new Set<string>()
  const assertWorksheetCount = (count: number) => {
    if (count > MAX_XLSX_WORKSHEETS) {
      throw appError('UNPROCESSABLE_ENTITY', {
        reason: `Excel 工作表数量超过上限 ${MAX_XLSX_WORKSHEETS} 张`,
      })
    }
  }
  const inspectEntry = async ({ part, method, crc, bytes, size }: XlsxEntry) => {
    const partKey = part.toLowerCase()

    const makeInspector = () =>
      worksheetBudget(
        limits,
        () => {
          worksheetParts.add(partKey)
          assertWorksheetCount(worksheetParts.size)
        },
        (rawTarget) => {
          // OPC 关系的基准目录是源部件所在目录，例如 xl/_rels/workbook.xml.rels 对应 xl/。
          const relationDirectory = posix.dirname(part)
          if (posix.basename(relationDirectory) !== '_rels') {
            invalidWorksheetXml()
          }
          const target = decodeURIComponent(rawTarget)
          const base = posix.dirname(relationDirectory)
          const targetPart = target.startsWith('/')
            ? posix.normalize(target).slice(1)
            : posix.join(base, target)
          worksheetTargets.add(targetPart.toLowerCase())
          assertWorksheetCount(worksheetTargets.size)
        },
        () => {
          assertWorksheetCount(++declaredSheets)
        },
        (cells) => {
          totalCells += cells
          if (totalCells > maxWorkbookCells) {
            throw appError('UNPROCESSABLE_ENTITY', {
              reason: `Excel 工作簿累计单元格预算超过上限 ${maxWorkbookCells} 个`,
            })
          }
        },
      )

    // 先按内容识别任意命名的 XML 工作表，再验证每个关系目标都实际通过了预算校验。
    let inspect = /\.(xml|rels)$/i.test(part) ? makeInspector() : undefined
    let sniffXml = inspect === undefined
    let entryBytes = 0
    let checksum = 0
    const consume = (chunk: Uint8Array) => {
      entryBytes += chunk.byteLength
      totalUncompressed += chunk.byteLength
      if (entryBytes > size) {
        invalidZip()
      }
      checksum = crc32(chunk, checksum)
      let xmlChunk = chunk
      if (sniffXml) {
        const first = chunk.findIndex(
          (byte) =>
            byte !== 0x20 &&
            byte !== 0x09 &&
            byte !== 0x0a &&
            byte !== 0x0d &&
            byte !== 0xef &&
            byte !== 0xbb &&
            byte !== 0xbf,
        )
        if (first >= 0) {
          sniffXml = false
          const start = chunk[first]
          if (start === 0x3c) {
            inspect = makeInspector()
            xmlChunk = chunk.subarray(first)
          }
        }
      }
      if (inspect && entryBytes > MAX_UNCOMPRESSED_XML_BYTES) {
        throw appError('UNPROCESSABLE_ENTITY', {
          reason: `Excel 部件解压后体积超过上限 ${MAX_UNCOMPRESSED_XML_BYTES} 字节，疑似压缩炸弹`,
        })
      }
      if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw appError('UNPROCESSABLE_ENTITY', {
          reason: `工作簿解压后总体积超过上限 ${MAX_TOTAL_UNCOMPRESSED_BYTES} 字节，疑似压缩炸弹`,
        })
      }
      inspect?.(xmlChunk, false)
    }
    if (method === 0) {
      for (let at = 0; at < bytes.length; at += 16384) {
        consume(bytes.subarray(at, at + 16384))
      }
    } else {
      const inflater = createInflateRaw({ rejectGarbageAfterEnd: true })
      inflater.end(bytes)
      for await (const chunk of inflater) {
        consume(chunk)
      }
    }
    if (entryBytes !== size || checksum !== crc) {
      invalidZip()
    }
    inspect?.(new Uint8Array(), true)
  }
  try {
    for (const entry of xlsxEntries(buffer)) {
      // 逐个解压才能在达到工作簿累计上限时立即中止。
      // eslint-disable-next-line no-await-in-loop
      await inspectEntry(entry)
    }
    if ([...worksheetTargets].some((target) => !worksheetParts.has(target))) {
      throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel 工作表关系指向无法校验的部件' })
    }
  } catch (error) {
    if (isAppErrorLike(error)) {
      throw error
    }
    throw appError(
      'UNPROCESSABLE_ENTITY',
      { reason: 'Excel 文件结构无效或已损坏' },
      { cause: error },
    )
  }
}

function trimTrailingBlankRows(matrix: string[][]): string[][] {
  while (matrix.length > 0) {
    const lastRow = matrix[matrix.length - 1] ?? []
    if (lastRow.every((cell) => cell === '')) {
      matrix.pop()
    } else {
      break
    }
  }
  return matrix
}

function toSpreadsheetData(
  matrix: readonly string[][],
  limits: SpreadsheetLimits,
): SpreadsheetData {
  const headers = matrix[0] ?? []
  const dataRowCount = Math.max(matrix.length - 1, 0)
  let maxRowWidth = 0
  for (let rowIndex = 1; rowIndex < matrix.length; rowIndex += 1) {
    const width = matrix[rowIndex]?.length ?? 0
    if (width > maxRowWidth) {
      maxRowWidth = width
    }
  }
  // 在补齐空单元格之前先做边界校验，避免恶意宽表在 `Array.fill` 时分配巨量内存
  assertSpreadsheetBounds(headers.length, dataRowCount, maxRowWidth, limits)

  const headerLength = headers.length
  // excelize.GetRows 会裁掉行尾连续空单元格；补齐至表头列数，保持与 CSV 及导入列索引一致
  const rows = matrix.slice(1).map((row) => {
    if (row.length >= headerLength) {
      return row
    }
    return [...row, ...Array.from<string>({ length: headerLength - row.length }).fill('')]
  })
  return { headers, rows }
}

/** 在补齐空单元格前校验列数、行数与单元格总数上限 */
function assertSpreadsheetBounds(
  headerCount: number,
  dataRowCount: number,
  maxRowWidth: number,
  limits: SpreadsheetLimits,
): void {
  const effectiveColumns = Math.max(headerCount, maxRowWidth)
  if (effectiveColumns > limits.maxColumns) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `表格列数 ${effectiveColumns} 超过上限 ${limits.maxColumns} 列`,
    })
  }
  if (dataRowCount > limits.maxRows) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `表格数据行数 ${dataRowCount} 超过上限 ${limits.maxRows} 行`,
    })
  }
  if (effectiveColumns * dataRowCount > limits.maxCells) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `表格单元格总数超过上限 ${limits.maxCells} 个`,
    })
  }
}

async function parseXlsx(buffer: Uint8Array, limits: SpreadsheetLimits): Promise<SpreadsheetData> {
  // excelize-wasm 0.1.4 未暴露 Go 的 Rows/Next/Columns。对同一份私有快照先校验所有工作表，再允许 GetRows 展开。
  const archive = Buffer.from(buffer)
  await assertXlsxBoundsBeforeExpand(archive, limits)
  const excelize = await loadExcelize()
  const file = excelize.OpenReader(archive, {
    UnzipSizeLimit: MAX_TOTAL_UNCOMPRESSED_BYTES,
    UnzipXMLSizeLimit: MAX_UNCOMPRESSED_XML_BYTES,
  })
  if (file.error) {
    throw appError(
      'UNPROCESSABLE_ENTITY',
      { reason: 'Excel 文件结构无效或已损坏' },
      { why: file.error },
    )
  }

  const firstSheet = file.GetSheetList().list[0]
  if (!firstSheet) {
    throw appError('UNPROCESSABLE_ENTITY', { reason: '无法定位 Excel 工作表内容' })
  }

  const parsed = file.GetRows(firstSheet)
  if (parsed.error) {
    throw appError(
      'UNPROCESSABLE_ENTITY',
      { reason: '无法解析 Excel 工作表内容' },
      { why: parsed.error },
    )
  }

  // WASM 装载的空工作表可能返回 null，按空行集处理。
  const rows = parsed.result as string[][] | null | undefined
  return toSpreadsheetData(trimTrailingBlankRows(rows ?? []), limits)
}

/**
 * 将 `csv-parse` 抛出的解析错误统一映射为 422 应用错误：
 * 未闭合引号保留可读文案，其余引号/格式错误归并为同一类提示。
 */
function mapCsvParseError(error: unknown): unknown {
  if (isAppErrorLike(error)) {
    return error
  }
  if (error instanceof CsvError && error.code === 'CSV_QUOTE_NOT_CLOSED') {
    return appError(
      'UNPROCESSABLE_ENTITY',
      { reason: 'CSV 文件存在未闭合的引号' },
      { cause: error },
    )
  }
  return appError('UNPROCESSABLE_ENTITY', { reason: 'CSV 文件引号或格式无效' }, { cause: error })
}

/**
 * 基于 `csv-parse` 流式解析 RFC 4180 CSV：
 * 支持 UTF-8 BOM、引号包裹逗号、`""` 转义、CRLF/LF 混合换行与字段内换行。
 * 通过 `on_record` 在逐条解析时增量校验列数、行数与单元格总数，超限即抛 422 中止解析流，
 * 避免把超大 CSV 全量展开为二维数组后再校验。
 */
function parseCsv(text: string, limits: SpreadsheetLimits, includeRowNumbers = false) {
  return new Promise<{ rows: string[][]; rowNumbers: number[] }>((resolve, reject) => {
    const rows: string[][] = []
    const rowNumbers: number[] = []
    let nextLine = 1
    let dataCellCount = 0
    const embeddedLineBreak = /\r\n?|\n/g

    const parser = parseCsvStream({
      bom: true,
      record_delimiter: ['\r\n', '\n', '\r'],
      quote: '"',
      escape: '"',
      relax_quotes: false,
      relax_column_count: true,
      skip_empty_lines: false,
      cast: false,
      on_record: (record: string[], context) => {
        const isHeader = context.records === 1
        if (record.length > limits.maxColumns) {
          throw appError('UNPROCESSABLE_ENTITY', {
            reason: `CSV 列数超过上限 ${limits.maxColumns} 列`,
          })
        }
        if (!isHeader) {
          if (context.records - 1 > limits.maxRows) {
            throw appError('UNPROCESSABLE_ENTITY', {
              reason: `CSV 数据行数超过上限 ${limits.maxRows} 行`,
            })
          }
          dataCellCount += record.length
          if (dataCellCount > limits.maxCells) {
            throw appError('UNPROCESSABLE_ENTITY', {
              reason: `CSV 单元格总数超过上限 ${limits.maxCells} 个`,
            })
          }
        }
        if (includeRowNumbers) {
          if (!isHeader) {
            rowNumbers.push(nextLine)
          }
          // csv-parse 的 lines 会把引号内的 CRLF 计为两行。记录分隔符和字段内换行分别计数。
          nextLine += 1
          for (const cell of record) {
            while (embeddedLineBreak.test(cell)) {
              nextLine += 1
            }
          }
        }
        return record
      },
    })

    parser.on('data', (record: string[]) => {
      rows.push(record)
    })
    parser.on('error', (error: unknown) => {
      reject(mapCsvParseError(error))
    })
    parser.on('end', () => {
      resolve({ rows: trimTrailingBlankRows(rows), rowNumbers })
    })

    parser.end(text)
  })
}

/**
 * 解析上传的 `.xlsx` 或 `.csv` 表格缓冲区，返回首行表头与其余数据行。
 * `.xlsx` 由 `excelize-wasm` 完整 OpenXML 引擎解析（内置解压体积上限防护），CSV 按 RFC 4180 解析。
 */
export async function parseSpreadsheetBuffer(
  params: ParseSpreadsheetBufferParams,
): Promise<SpreadsheetData> {
  const { buffer, filename, mimeType } = params
  const limits = resolveSpreadsheetLimits(params)

  if (buffer.byteLength > limits.maxBytes) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `表格文件大小 ${buffer.byteLength} 字节超过上限 ${limits.maxBytes} 字节`,
    })
  }

  const lowerFilename = filename.toLowerCase()
  const isCsv = lowerFilename.endsWith('.csv')
  const isXlsx = lowerFilename.endsWith('.xlsx')
  const isZip = isZipBuffer(buffer)
  if ((isCsv && isZip) || (isXlsx && !isZip)) {
    throw appError('UNPROCESSABLE_ENTITY', { reason: '表格文件内容与扩展名不符' })
  }
  if (isZip) {
    return parseXlsx(buffer, limits)
  }

  const lowerMimeType = (mimeType ?? '').toLowerCase()
  if (isCsv || lowerMimeType.includes('csv') || lowerMimeType === 'text/plain') {
    const { rows, rowNumbers } = await parseCsv(
      decodeUtf8(buffer),
      limits,
      params.includeRowNumbers,
    )
    const data = toSpreadsheetData(rows, limits)
    return params.includeRowNumbers
      ? { ...data, rowNumbers: rowNumbers.slice(0, data.rows.length) }
      : data
  }
  if (lowerMimeType.includes('spreadsheetml')) {
    return parseXlsx(buffer, limits)
  }
  throw appError('UNPROCESSABLE_ENTITY', {
    reason: '仅支持 .xlsx 或 .csv 格式的表格文件',
  })
}
