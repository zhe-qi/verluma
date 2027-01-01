import type { CsvPool, CsvSource } from './csv.ts'

const maxBytes = 16 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function region(row: number, width: number, fields: readonly string[], source: CsvSource) {
  const first = fields.find((cell) => cell.trim())?.trim() ?? ''
  const footnote =
    /^(?:注[：:0-9]|(?:备注|附注)(?:\s|[:：]|$)|单位[：:]|[*†‡]|notes?:|units?:)/iu.test(first)
  return {
    kind: 'cells',
    role: footnote ? 'footnote' : 'table',
    ...((footnote || !first || fields.length !== width) && { reviewRequired: true }),
    sheet: 'CSV',
    startRow: row,
    endRow: row,
    startColumn: 1,
    endColumn: fields.length,
    firstLine: source.firstLine,
    lastLine: source.lastLine,
  } as const
}

export async function parseCsv(pool: CsvPool, bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!bytes.length || bytes.length > maxBytes) {
    throw new Error('CSV 文件大小无效')
  }
  async function* input() {
    yield bytes
  }
  const regions: ReturnType<typeof region>[] = []
  let width = 0
  let offset = 0
  let line = 1
  function append(fields: readonly string[], source?: CsvSource) {
    if (
      !source ||
      source.firstLine !== line ||
      source.fromByte !== offset ||
      offset >= bytes.length ||
      source.toByte < offset ||
      source.toByte > bytes.length
    ) {
      throw new Error('CSV 原件位置不连续')
    }
    // 仅核对 Rust 给出的字节区间和物理换行，不重新解释引号或分隔字段。
    for (; offset < source.toByte; offset++) {
      if (bytes[offset] === 10 || (bytes[offset] === 13 && bytes[offset + 1] !== 10)) {
        line++
      }
    }
    if (source.lastLine !== line || line > 500_000) {
      throw new Error('CSV 物理行号无效或超限')
    }
    if (offset < bytes.length) {
      if (bytes[offset] !== 13 && bytes[offset] !== 10) {
        throw new Error('CSV 记录终止符无效')
      }
      offset += bytes[offset] === 13 && bytes[offset + 1] === 10 ? 2 : 1
      line++
    }
    regions.push(region(regions.length + 1, width, fields, source))
  }

  const events = pool.readCsv(input(), {
    signal,
    sourcePositions: true,
    timeoutMs: 60_000,
    limits: {
      maxBytes,
      maxRows: 65_535,
      maxColumns: 16_384,
      maxCells: 500_000,
      maxRecordBytes: 1_048_576,
      maxFieldBytes: 1_048_576,
    },
    batch: { maxRows: 512, targetBytes: 512 * 1024, maxInFlightBytes: 2 * 1024 * 1024 },
  })
  for await (const event of events) {
    signal.throwIfAborted()
    if (event.kind === 'header') {
      width = event.fields.length
      append(event.fields, event.source)
    } else {
      for (const row of event.rows) {
        append(row.fields, row.source)
      }
    }
  }
  signal.throwIfAborted()
  if (offset !== bytes.length || !width) {
    throw new Error('CSV 记录不完整')
  }
  // 数据库按 LF 定位。仅对单独 CR 做等字节替换，转换后须复核，原件摘要仍由上传入口计算。
  const original = decoder.decode(bytes)
  const body = original.replace(/\r(?!\n)/gu, '\n')
  const sourceMap = {
    version: 1,
    parserVersion: 'rust-csv-v1',
    format: 'csv',
    reviewRequired: original !== body,
    regions,
  } as const
  return { body, sourceMap }
}
