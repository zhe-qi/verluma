import type { Policy } from './protocol.ts'
import { CsvError, type CsvEvent, type CsvRow } from './types.ts'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function check(condition: unknown): asserts condition {
  if (!condition) {
    throw new CsvError('PROTOCOL_ERROR')
  }
}

function decodeField(bytes: Buffer): string {
  try {
    return decoder.decode(bytes)
  } catch {
    // 原始输入的 UTF-8 已由 Rust 校验。此处失败说明输出帧损坏。
    throw new CsvError('PROTOCOL_ERROR')
  }
}

const encoder = new TextEncoder()

// UTF-8 每个 UTF-16 码元至多占 3 字节。靠近帧尾时核对已消费的码元，
// 防止伪造的短帧让 Buffer.write 静默截断最后一个字段。
function writeText(output: Buffer, offset: number, text: string) {
  if (text.length * 3 <= output.length - offset) {
    return output.write(text, offset)
  }
  const { read, written } = encoder.encodeInto(text, output.subarray(offset))
  check(read === text.length)
  return written
}

// 主线程分批时已算出帧长。先限定申请范围，再边编码边核对实际长度，
// 不再对整批字段逐格重算 UTF-8 字节数。
export function encodeFrame(
  fields: readonly (readonly string[])[],
  length: number,
  { limits, batch }: Policy,
  reserve: (length: number) => Buffer,
): number {
  check(Array.isArray(fields) && fields.length > 0 && fields.length <= batch.maxRows)
  check(
    Number.isSafeInteger(length) &&
      length >= 4 + fields.length * 12 &&
      length <= batch.maxInFlightBytes,
  )
  const output = reserve(length)
  check(output.length === length)
  let offset = output.writeUInt32LE(fields.length, 0)
  for (const row of fields) {
    check(Array.isArray(row) && row.length > 0 && row.length <= limits.maxColumns)
    check(offset + 8 + 4 * row.length <= length)
    offset = output.writeUInt32LE(0, offset)
    offset = output.writeUInt32LE(row.length, offset)
    for (const value of row) {
      const prefix = offset
      offset += 4
      check(
        typeof value === 'string' &&
          value.length <= limits.maxFieldBytes &&
          offset + value.length <= length &&
          value.isWellFormed(),
      )
      // 长字段按 UTF-16 边界切段，避免拆开代理对或创建整字段的临时 UTF-8 数组。
      let start = 0
      while (value.length - start > 65536) {
        let end = start + 65536
        const last = value.charCodeAt(end - 1)
        if (last >= 0xd800 && last <= 0xdbff) {
          end--
        }
        offset += writeText(output, offset, value.slice(start, end))
        start = end
      }
      offset += writeText(output, offset, start === 0 ? value : value.slice(start))
      const bytes = offset - prefix - 4
      check(bytes <= limits.maxFieldBytes)
      output.writeUInt32LE(bytes, prefix)
    }
  }
  check(offset === length)
  return length
}

export function decodeFrame(
  input: Buffer,
  ordinal: number,
  { limits, batch, sourcePositions }: Policy,
  rows: number,
  target: number,
): CsvEvent {
  check(input.length >= 4 && input.length <= batch.maxInFlightBytes)
  const count = input.readUInt32LE(0)
  check(count > 0 && count <= rows && count <= batch.maxRows && count * 12 + 4 <= input.length)
  check(ordinal === 0 ? count === 1 : ordinal + count - 1 <= (limits.maxRows ?? 0xffffffff))
  check(count === 1 || input.length <= target)
  const result: CsvRow[] = []
  let offset = 4
  let previousLine = 0
  let cells = 0
  for (let record = 0; record < count; record++) {
    check(offset + 8 <= input.length)
    const line = input.readUInt32LE(offset)
    const width = input.readUInt32LE(offset + 4)
    offset += 8
    cells += width
    check(line > previousLine && cells <= limits.maxCells)
    check(width > 0 && width <= limits.maxColumns && offset + 4 * width <= input.length)
    const fields: string[] = []
    for (let column = 0; column < width; column++) {
      check(offset + 4 <= input.length)
      const bytes = input.readUInt32LE(offset)
      offset += 4
      check(bytes <= limits.maxFieldBytes && offset + bytes <= input.length)
      fields.push(bytes === 0 ? '' : decodeField(input.subarray(offset, offset + bytes)))
      offset += bytes
    }
    const row: CsvRow = { ordinal: ordinal + record, line, fields }
    previousLine = line
    if (sourcePositions) {
      check(offset + 12 <= input.length)
      const lastLine = input.readUInt32LE(offset)
      const fromByte = input.readUInt32LE(offset + 4)
      const toByte = input.readUInt32LE(offset + 8)
      check(lastLine >= line && fromByte <= toByte && toByte <= limits.maxBytes)
      row.source = { firstLine: line, lastLine, fromByte, toByte }
      previousLine = lastLine
      offset += 12
    }
    result.push(row)
  }
  check(offset === input.length)
  if (ordinal === 0) {
    const header = result[0]
    check(header)
    return {
      kind: 'header',
      fields: header.fields,
      ...(header.source && { source: header.source }),
    }
  }
  return { kind: 'rows', rows: result }
}
