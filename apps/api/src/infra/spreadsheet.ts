import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CsvError, parse as parseCsvStream } from 'csv-parse'
import { init, type Border, type Style } from 'excelize-wasm'
import { Unzip, UnzipInflate } from 'fflate'

import { appError, isAppErrorLike } from '#shared/errors'

/** 表格单元格允许的原始值类型 */
type CellValue = string | number | boolean | null | undefined

/** 解析后的表格数据（首行为表头） */
export interface SpreadsheetData {
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly string[]>
}

export interface BuildStyledXlsxParams {
  readonly sheetName?: string
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly CellValue[]>
}

export interface ParseSpreadsheetBufferParams {
  readonly buffer: Uint8Array
  readonly filename: string
  readonly mimeType?: string | null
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

function isWideCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6))
  )
}

/** 估算显示宽度：CJK 等宽字符按 2 计 */
function displayWidth(value: string): number {
  let width = 0
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    width += isWideCodePoint(code) ? 2 : 1
  }
  return width
}

function columnName(index: number): string {
  let remaining = index + 1
  let name = ''
  while (remaining > 0) {
    const offset = (remaining - 1) % 26
    name = String.fromCharCode(65 + offset) + name
    remaining = Math.floor((remaining - 1) / 26)
  }
  return name
}

/** 中和电子表格公式注入：公式前缀字符前补单引号，强制按文本处理 */
function neutralizeFormula(value: string): string {
  return /^\s*[=+\-@]/.test(value) ? `'${value}` : value
}

function formatCellText(value: CellValue): string {
  if (value === null || value === undefined) {
    return ''
  }
  if (typeof value === 'string') {
    return neutralizeFormula(value)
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
  const { headers, rows } = params
  const sheetName = sanitizeSheetName(params.sheetName)
  const excelize = await loadExcelize()

  const file = excelize.NewFile()
  assertNoExcelizeError(file.error, '创建 Excel 工作簿')

  if (sheetName !== DEFAULT_SHEET_NAME) {
    assertNoExcelizeError(file.SetSheetName(DEFAULT_SHEET_NAME, sheetName).error, '重命名工作表')
  }

  const headerStyle = file.NewStyle(HEADER_STYLE)
  assertNoExcelizeError(headerStyle.error, '创建表头样式')
  const dataStyle = file.NewStyle(DATA_STYLE)
  assertNoExcelizeError(dataStyle.error, '创建数据单元格样式')

  if (headers.length > 0) {
    assertNoExcelizeError(file.SetSheetRow(sheetName, 'A1', [...headers]).error, '写入表头行')
  }

  const maxColumnWidth = 48
  const columnPadding = 2
  const columnWidths = headers.map(displayWidth)
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    assertNoExcelizeError(
      file.SetSheetRow(
        sheetName,
        `A${rowIndex + 2}`,
        row.map((cell, index) => {
          const previous = columnWidths[index]
          if (previous !== undefined && previous < maxColumnWidth - columnPadding) {
            columnWidths[index] = Math.max(previous, displayWidth(String(cell ?? '')))
          }
          return formatCellText(cell)
        }),
      ).error,
      '写入数据行',
    )
  }

  if (headers.length > 0) {
    const lastColumn = columnName(headers.length - 1)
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
      const col = columnName(columnIndex)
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

  const written = file.WriteToBuffer()
  assertNoExcelizeError(written.error, '序列化 Excel 缓冲区')
  if (!(written.buffer instanceof Uint8Array)) {
    throw appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'Excel 序列化结果不是有效的二进制缓冲区',
    })
  }
  return written.buffer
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

/** 流式 ZIP 解压每次推入的字节数，覆盖跨块条目并验证分块解压路径 */
const ZIP_PUSH_CHUNK_BYTES = 1024

const XML_NAME = /[^\s/<>="'?]+/y
const XML_ATTRIBUTE = /\s+([^\s/<>="'?]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y
const CELL_REFERENCE = /^([A-Za-z]+)([1-9]\d*)$/

function invalidWorksheetXml(): never {
  throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel 工作表 XML 结构无效或已损坏' })
}

function decodeXmlAttribute(value: string): string {
  return value.replace(/&([^;&\s]+);|&/g, (_match, entity: string | undefined) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'apos':
        return "'"
      case 'quot':
        return '"'
    }
    if (entity !== undefined && /^#(?:x[\da-f]+|\d+)$/i.test(entity)) {
      const codePoint = entity.startsWith('#x')
        ? Number.parseInt(entity.slice(2), 16)
        : Number(entity.slice(1))
      if (codePoint > 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint)
      }
    }
    return invalidWorksheetXml()
  })
}

/** 流式读取标记，支持命名空间、单引号和隐式行列。 */
function worksheetBudget(
  limits: SpreadsheetLimits,
  onWorksheet: () => void,
  onRelationship: (target: string) => void,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const stack: string[] = []
  let pending = ''
  let worksheet = false
  let rootSeen = false
  let relationships = false
  let row = 0
  let column = 0
  let maxRow = 0
  let maxColumn = 0
  let token = ''
  let offset = 0
  let quote: string | undefined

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
      if (ref !== undefined && !/^[1-9]\d*$/.test(ref)) {
        invalidWorksheetXml()
      }
      physicalRows += 1
      physicalColumns = 0
      row = Math.max(row + 1, Number(ref ?? 0))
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
  }

  function readTag(tag: string) {
    const closing = tag.startsWith('/')
    XML_NAME.lastIndex = closing ? 1 : 0
    const qualified = XML_NAME.exec(tag)?.[0]
    if (!qualified) {
      invalidWorksheetXml()
    }
    let cursor = XML_NAME.lastIndex
    if (closing) {
      if (stack.pop() !== qualified || tag.slice(cursor).trim() !== '') {
        invalidWorksheetXml()
      }
      return
    }
    const name = qualified.slice(qualified.lastIndexOf(':') + 1)
    const relationship = relationships && name === 'Relationship'
    const relationshipAttrs = relationship ? new Map<string, string>() : undefined
    let reference: string | undefined
    while (cursor < tag.length) {
      XML_ATTRIBUTE.lastIndex = cursor
      const attr = XML_ATTRIBUTE.exec(tag)
      if (!attr) {
        break
      }
      cursor = XML_ATTRIBUTE.lastIndex
      const attrName = attr[1] ?? ''
      if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
        continue
      }
      const localName = attrName.slice(attrName.lastIndexOf(':') + 1)
      const value = attr[2] ?? attr[3] ?? ''
      if (relationshipAttrs) {
        if (relationshipAttrs.has(localName)) {
          invalidWorksheetXml()
        }
        relationshipAttrs.set(localName, decodeXmlAttribute(value))
      }
      if (worksheet && localName === (name === 'dimension' ? 'ref' : 'r')) {
        if (reference !== undefined) {
          invalidWorksheetXml()
        }
        reference = decodeXmlAttribute(value)
      }
    }
    const suffix = tag.slice(cursor).trim()
    if (suffix !== '' && suffix !== '/') {
      invalidWorksheetXml()
    }
    if (stack.length === 0) {
      if (rootSeen) {
        invalidWorksheetXml()
      }
      rootSeen = true
      worksheet = name === 'worksheet'
      relationships = name === 'Relationships'
      if (worksheet) {
        onWorksheet()
      }
    }
    if (relationshipAttrs?.get('Type')?.endsWith('/worksheet')) {
      const target = relationshipAttrs.get('Target')
      if (!target || relationshipAttrs.get('TargetMode') === 'External') {
        invalidWorksheetXml()
      }
      onRelationship(target)
    }
    if (worksheet && (name === 'row' || name === 'c' || name === 'dimension')) {
      countPosition(name, reference)
    }
    if (suffix !== '/') {
      stack.push(qualified)
    }
  }

  return (chunk: Uint8Array, final: boolean) => {
    pending += decoder.decode(chunk, { stream: !final })
    while (pending.length > 0) {
      if (token === '') {
        const start = pending.indexOf('<')
        if (start < 0) {
          pending = ''
          break
        }
        pending = pending.slice(start)
        if (['<!--', '<![CDATA[', '<?', '</'].some((prefix) => prefix.startsWith(pending))) {
          break
        }
        if (pending.startsWith('<!--')) {
          token = '-->'
          offset = 4
        } else if (pending.startsWith('<![CDATA[')) {
          token = ']]>'
          offset = 9
        } else if (pending.startsWith('<?')) {
          token = '?>'
          offset = 2
        } else if (pending.startsWith('<!')) {
          invalidWorksheetXml()
        } else {
          token = '>'
          offset = 1
        }
      }

      if (token !== '>') {
        const end = pending.indexOf(token, offset)
        if (end < 0) {
          pending = pending.slice(Math.max(offset, pending.length - token.length + 1))
          offset = 0
          break
        }
        pending = pending.slice(end + token.length)
        token = ''
        continue
      }

      for (; offset < pending.length; offset += 1) {
        const char = pending[offset]
        if (quote !== undefined) {
          if (char === quote) {
            quote = undefined
          }
        } else if (char === '"' || char === "'") {
          quote = char
        } else if (char === '>') {
          readTag(pending.slice(1, offset))
          pending = pending.slice(offset + 1)
          token = ''
          break
        } else if (char === '<') {
          invalidWorksheetXml()
        }
      }
      if (token !== '') {
        break
      }
    }
    if (final && (pending.length !== 0 || token !== '' || stack.length !== 0 || !rootSeen)) {
      invalidWorksheetXml()
    }
  }
}

/** 流式校验 ZIP 字节与工作表坐标预算，在 Excelize 分配稀疏表之前中断。 */
function assertXlsxBoundsBeforeExpand(buffer: Uint8Array, limits: SpreadsheetLimits): void {
  let totalUncompressed = 0
  const worksheetParts = new Set<string>()
  const worksheetTargets = new Set<string>()
  const entryNames = new Set<string>()
  const unzipper = new Unzip()
  unzipper.register(UnzipInflate)
  unzipper.onfile = (file) => {
    const part = posix.normalize(file.name.replace(/^\/+/, ''))
    const partKey = part.toLowerCase()
    if (entryNames.has(partKey)) {
      invalidWorksheetXml()
    }
    entryNames.add(partKey)

    const makeInspector = () =>
      worksheetBudget(
        limits,
        () => {
          worksheetParts.add(partKey)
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
        },
      )

    // 先按内容识别任意命名的 XML 工作表，再验证每个关系目标都实际通过了预算校验。
    let inspect = /\.(xml|rels)$/i.test(part) ? makeInspector() : undefined
    let sniffXml = inspect === undefined
    let entryBytes = 0
    file.ondata = (error, chunk, final) => {
      if (error) {
        throw error
      }
      entryBytes += chunk.byteLength
      totalUncompressed += chunk.byteLength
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
      inspect?.(xmlChunk, final)
    }
    file.start()
  }
  try {
    for (let offset = 0; offset < buffer.byteLength; offset += ZIP_PUSH_CHUNK_BYTES) {
      const end = Math.min(offset + ZIP_PUSH_CHUNK_BYTES, buffer.byteLength)
      unzipper.push(buffer.subarray(offset, end), end >= buffer.byteLength)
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
  // 先用工作表 XML 的真实行列引用拒绝超大/超稀疏表，避免 `GetRows` 全量展开导致 OOM
  assertXlsxBoundsBeforeExpand(buffer, limits)
  const excelize = await loadExcelize()
  const file = excelize.OpenReader(buffer, {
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
function parseCsv(text: string, limits: SpreadsheetLimits): Promise<string[][]> {
  return new Promise((resolve, reject) => {
    const rows: string[][] = []
    let dataCellCount = 0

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
      resolve(trimTrailingBlankRows(rows))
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

  if (isZipBuffer(buffer)) {
    return parseXlsx(buffer, limits)
  }

  const lowerFilename = filename.toLowerCase()
  const lowerMimeType = (mimeType ?? '').toLowerCase()
  if (
    lowerFilename.endsWith('.csv') ||
    lowerMimeType.includes('csv') ||
    lowerMimeType === 'text/plain'
  ) {
    return toSpreadsheetData(await parseCsv(decodeUtf8(buffer), limits), limits)
  }
  if (lowerFilename.endsWith('.xlsx') || lowerMimeType.includes('spreadsheetml')) {
    return parseXlsx(buffer, limits)
  }
  throw appError('UNPROCESSABLE_ENTITY', {
    reason: '仅支持 .xlsx 或 .csv 格式的表格文件',
  })
}
