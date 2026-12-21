import { type FileHandle } from 'node:fs/promises'
import { posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'

import { SaxesParser } from 'saxes'

import { appError, isAppErrorLike } from '#shared/errors'

import type { TransferPolicy } from './transfer-policy.ts'

const MAX_XLSX_ZIP_ENTRIES = 1024
type SpreadsheetLimits = Pick<
  TransferPolicy,
  'maxColumns' | 'maxCells' | 'maxUnzipBytes' | 'maxSheets'
> & { maxRows: number }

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
  strings: { count: number; highest: number },
  sharedPart: boolean,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parser = new SaxesParser({ xmlns: true })
  let worksheet = false
  let depth = 0
  let sharedCell = false
  let valueOpen = false
  let indexText: string | undefined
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
    return { col, line }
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
      if (ref === undefined) {
        column++
      } else {
        const { col, line } = readCellPosition(ref)
        if (line !== row) {
          throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel XML 数据行数与单元格行号不一致' })
        }
        if (col <= column) {
          throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel XML 列数或顺序无效' })
        }
        column = col
      }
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
  const indexChunk = (value: string) => {
    if (!valueOpen) {
      return
    }
    if (!/^\d*$/u.test(value) || value.length + (indexText?.length ?? 0) > 10) {
      invalidWorksheetXml()
    }
    indexText = (indexText ?? '') + value
  }
  parser.on('text', indexChunk)
  parser.on('cdata', indexChunk)
  parser.on('closetag', (tag) => {
    if (sharedCell && tag.local === 'v') {
      valueOpen = false
    }
    if (sharedCell && tag.local === 'c') {
      if (!indexText) {
        invalidWorksheetXml()
      }
      strings.highest = Math.max(strings.highest, Number(indexText))
      sharedCell = false
    }
    depth--
  })
  parser.on('opentag', (tag) => {
    const name = tag.local
    depth++
    if (valueOpen) {
      invalidWorksheetXml()
    }
    if (sharedPart) {
      if (depth === 1 && name !== 'sst') {
        invalidWorksheetXml()
      }
      if (depth === 2 && name === 'si') {
        strings.count++
      }
    }
    if (worksheet && name === 'c') {
      if (sharedCell) {
        invalidWorksheetXml()
      }
      const types = Object.values(tag.attributes).filter((attr) => attr.local === 't')
      if (types.length > 1) {
        invalidWorksheetXml()
      }
      sharedCell = types[0]?.value === 's'
      indexText = undefined
    } else if (sharedCell && name === 'v') {
      if (indexText !== undefined) {
        invalidWorksheetXml()
      }
      indexText = ''
      valueOpen = true
    }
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
  readonly data: number
  readonly packed: number
  readonly end: number
}

/** 与 Go archive/zip 一样从末尾定位 EOCD，仅接受单卷、无前缀且目录紧邻结束记录的归档。 */
function xlsxDirectory(zip: Buffer, base: number) {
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
      zip.readBigUInt64LE(locator + 8) !== BigInt(base + record) ||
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
    offset + size !== base + directoryEnd ||
    size > 8 * 1024 * 1024
  ) {
    invalidZip()
  }
  if (count > MAX_XLSX_ZIP_ENTRIES) {
    throw appError('UNPROCESSABLE_ENTITY', {
      reason: `Excel ZIP 条目数量超过上限 ${MAX_XLSX_ZIP_ENTRIES} 个`,
    })
  }
  return { offset, count, directoryEnd: size }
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

async function xlsxEntries(file: FileHandle, length: number, signal: AbortSignal) {
  async function read(position: number, count: number) {
    signal.throwIfAborted()
    if (position < 0 || position + count > length) {
      invalidZip()
    }
    const bytes = Buffer.alloc(count)
    if ((await file.read(bytes, 0, count, position)).bytesRead !== count) {
      invalidZip()
    }
    return bytes
  }
  // 最长注释、EOCD 与 ZIP64 定位结构。目录另设独立硬上限，载荷只流式读取。
  const base = Math.max(0, length - 65535 - 22 - 76)
  const { offset, count, directoryEnd } = xlsxDirectory(await read(base, length - base), base)
  const zip = await read(offset, directoryEnd)
  const names = new Set<string>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const entries: XlsxEntry[] = []
  let at = 0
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
    // oxlint-disable-next-line no-await-in-loop -- 按目录顺序校验每个本地头
    const localHeader = await read(start, 30)
    if (
      start + 30 > offset ||
      localHeader.readUInt32LE(0) !== 0x04034b50 ||
      localHeader.readUInt16LE(6) !== flags ||
      localHeader.readUInt16LE(8) !== method ||
      localHeader.readUInt16LE(26) !== name.length
    ) {
      invalidZip()
    }
    const localExtra = start + 30 + name.length
    const data = localExtra + localHeader.readUInt16LE(28)
    let end = data + central.packed
    if (end > offset || (method === 0 && central.size !== central.packed)) {
      invalidZip()
    }
    // oxlint-disable-next-line no-await-in-loop -- 头部长度经校验后才能读取变长字段
    const extra = await read(start + 30, data - start - 30)
    if (!extra.subarray(0, name.length).equals(name)) {
      invalidZip()
    }
    const local = zipFields(
      extra.subarray(name.length),
      localHeader.readUInt32LE(22),
      localHeader.readUInt32LE(18),
    )
    // 流式写入可在本地头留零值，实际 CRC 和大小必须由紧随数据的描述符确认。
    const descriptor = (flags & 8) !== 0
    const matches = (value: number, expected: number) =>
      value === expected || (descriptor && value === 0)
    if (
      !matches(localHeader.readUInt32LE(14), crc) ||
      !matches(local.size, central.size) ||
      !matches(local.packed, central.packed)
    ) {
      invalidZip()
    }

    if (descriptor) {
      // oxlint-disable-next-line no-await-in-loop -- 描述符必须紧接当前条目
      const footer = await read(end, 24)
      let index = 0
      if (footer.readUInt32LE(0) === 0x08074b50) {
        index = 4
        end += 4
      }
      const wide = central.zip64 || local.zip64
      const readSize = (at: number) =>
        wide ? Number(footer.readBigUInt64LE(at)) : footer.readUInt32LE(at)
      if (
        footer.readUInt32LE(index) !== crc ||
        readSize(index + 4) !== central.packed ||
        readSize(index + (wide ? 12 : 8)) !== central.size
      ) {
        invalidZip()
      }
      end += wide ? 20 : 12
    }
    entries.push({
      part,
      method,
      crc,
      size: central.size,
      start,
      data,
      packed: central.packed,
      end,
    })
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
export async function preflightXlsx(
  file: FileHandle,
  length: number,
  signal: AbortSignal,
  limits: SpreadsheetLimits,
): Promise<void> {
  let totalUncompressed = 0
  let declaredSheets = 0
  let totalCells = 0
  const strings = { count: 0, highest: -1 }
  // 所有工作表共享预算，包含各自的表头。
  const maxWorkbookCells = limits.maxCells
  const worksheetParts = new Set<string>()
  const worksheetTargets = new Set<string>()
  const assertWorksheetCount = (count: number) => {
    if (count > limits.maxSheets) {
      throw appError('UNPROCESSABLE_ENTITY', {
        reason: `Excel 工作表数量超过上限 ${limits.maxSheets} 张`,
      })
    }
  }
  const inspectEntry = async ({ part, method, crc, data, packed, size }: XlsxEntry) => {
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
        strings,
        partKey === 'xl/sharedstrings.xml',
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
      if (inspect && entryBytes > limits.maxUnzipBytes) {
        throw appError('UNPROCESSABLE_ENTITY', {
          reason: `Excel 部件解压后体积超过上限 ${limits.maxUnzipBytes} 字节，疑似压缩炸弹`,
        })
      }
      if (totalUncompressed > limits.maxUnzipBytes) {
        throw appError('UNPROCESSABLE_ENTITY', {
          reason: `工作簿解压后总体积超过上限 ${limits.maxUnzipBytes} 字节，疑似压缩炸弹`,
        })
      }
      inspect?.(xmlChunk, false)
    }
    if (packed) {
      async function* compressed() {
        let offset = 0
        while (offset < packed) {
          signal.throwIfAborted()
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, packed - offset))
          // oxlint-disable-next-line no-await-in-loop -- 消费方读取下一块时才推进文件位置
          const { bytesRead } = await file.read(chunk, 0, chunk.length, data + offset)
          if (!bytesRead) {
            invalidZip()
          }
          offset += bytesRead
          yield chunk.subarray(0, bytesRead)
        }
      }
      const source = compressed()
      async function check(chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          consume(chunk)
        }
      }
      if (method === 0) {
        await check(source)
      } else {
        await pipeline(source, createInflateRaw({ rejectGarbageAfterEnd: true }), check, { signal })
      }
    }
    if (entryBytes !== size || checksum !== crc) {
      invalidZip()
    }
    inspect?.(new Uint8Array(), true)
  }
  try {
    for (const entry of await xlsxEntries(file, length, signal)) {
      // 逐个解压才能在达到工作簿累计上限时立即中止。
      // eslint-disable-next-line no-await-in-loop
      await inspectEntry(entry)
    }
    if (strings.highest >= strings.count) {
      invalidWorksheetXml()
    }
    if ([...worksheetTargets].some((target) => !worksheetParts.has(target))) {
      throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel 工作表关系指向无法校验的部件' })
    }
  } catch (error) {
    signal.throwIfAborted()
    if (isAppErrorLike(error)) {
      throw error
    }
    if (
      error instanceof Error &&
      'code' in error &&
      ['EIO', 'EMFILE', 'ENOSPC', 'EBADF'].includes(String(error.code))
    ) {
      throw error
    }
    throw appError('UNPROCESSABLE_ENTITY', { reason: 'Excel ZIP 或 XML 结构无效或已损坏' })
  }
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
