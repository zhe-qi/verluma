import { type FileHandle, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Fiber, Exit } from 'effect'

import { CapacityUnavailable, appError, isAppErrorLike, type AppError } from '#shared/errors'
import { spreadsheetFormats, XLSX_MAX_ROWS } from '#shared/spreadsheet-formats'
import type { ExportFileFormat } from '@verluma/contract'
import { ExcelizeError, readRows, writeRows, type ExcelizeLimits } from '@verluma/excelize'

import { CsvService, readCsvSource, encodeCsvSource } from './csv.ts'
import { strongObjectEtag } from './storage-object.ts'
import type { StorageStreams } from './storage-stream.ts'
import { StorageService, objectVersionConflict } from './storage.layer.ts'
import type { TransferPolicy } from './transfer-policy.ts'

type Input = Omit<Parameters<StorageStreams['downloadTo']>[0], 'write' | 'maxBytes'> & {
  format: ExportFileFormat
  policy: TransferPolicy
  checksumSha256?: string
  snapshotKey?: string
}
type Row = readonly string[]
type Page = readonly Row[]
type Sheet = { name: string; headers: Row; rows: Iterable<Row> | AsyncIterable<Row> }
type Output = { format: ExportFileFormat; policy: TransferPolicy; sheets: readonly Sheet[] }
export interface SpreadsheetBatch {
  sheet: string
  headers: Row
  rows: readonly { line: number; ordinal: number; fields: Row }[]
}

function limitsFor(p: TransferPolicy, allocated = 0): ExcelizeLimits {
  if (allocated >= p.maxTempBytes) {
    throw appError('UNPROCESSABLE_ENTITY', { reason: '临时快照超过文件预算' })
  }
  return {
    ...p,
    maxTempBytes: p.maxTempBytes - allocated,
    maxRows: XLSX_MAX_ROWS,
    maxFrameBytes: Math.max(4 * 1024 * 1024, 256 + p.maxColumns * 98308),
    maxQueue: p.maxProcesses,
    queueTimeoutMs: 2000,
  }
}

function preflightReason(error: ExcelizeError, policy: TransferPolicy) {
  switch (error.reason) {
    case 'ZIP_INVALID':
      return 'Excel ZIP 目录或条目无效'
    case 'ZIP_ENTRIES':
      return 'Excel ZIP 条目数量超过上限 1024 个'
    case 'ZIP_OVERLAP':
      return 'Excel ZIP 条目区间重叠或不连续'
    case 'ZIP_OR_XML':
      return 'Excel ZIP 或 XML 结构无效或已损坏'
    case 'XML_INVALID':
      return 'Excel 工作表 XML 结构无效或已损坏'
    case 'ROW_MISMATCH':
      return 'Excel XML 数据行数与单元格行号不一致'
    case 'COLUMN_ORDER':
      return 'Excel XML 列数或顺序无效'
    case 'WORKSHEET_TARGET':
      return 'Excel 工作表关系指向无法校验的部件'
    case 'PART_SIZE':
      return `Excel 部件解压后体积超过上限 ${policy.maxUnzipBytes} 字节，疑似压缩炸弹`
    case 'UNZIP_SIZE':
      return `工作簿解压后总体积超过上限 ${policy.maxUnzipBytes} 字节，疑似压缩炸弹`
    case 'SHEETS':
      return `Excel 工作表数量超过上限 ${policy.maxSheets} 张`
    case 'WORKBOOK_CELLS':
      return `Excel 工作簿累计单元格预算超过上限 ${policy.maxCells} 个`
    case 'COLUMNS':
      return `表格列数 ${error.column} 超过上限 ${policy.maxColumns} 列`
    case 'ROWS':
      return `表格数据行数 ${error.row! - 1} 超过上限 ${spreadsheetFormats.xlsx.maxDataRows} 行`
    case 'CELLS':
      return `表格单元格总数超过上限 ${policy.maxCells} 个`
    case undefined:
      return undefined
  }
}

function failure(error: unknown, input?: TransferPolicy) {
  if (isAppErrorLike(error)) {
    return error as AppError
  }
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (input && code === 'FILE_INVALID' && error instanceof Error && 'reason' in error) {
    if (error.reason === 'UNCLOSED_QUOTE') {
      return appError('UNPROCESSABLE_ENTITY', { reason: 'CSV 引号未闭合' })
    }
    if (error.reason === 'CONTROL_CHARACTER') {
      return appError('UNPROCESSABLE_ENTITY', { reason: 'CSV 含非法二进制字节' })
    }
  }
  if (input && (code === 'FILE_INVALID' || code === 'LIMIT_EXCEEDED')) {
    const detail = error instanceof ExcelizeError ? preflightReason(error, input) : undefined
    return appError('UNPROCESSABLE_ENTITY', {
      reason: detail ?? (code === 'FILE_INVALID' ? '文件格式无效或已损坏' : '文件超过处理预算'),
    })
  }
  if (code === 'QUEUE_FULL' || code === 'QUEUE_TIMEOUT') {
    return appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '文件处理容量暂时不足',
    })
  }
  const known = [
    'BINARY_MISSING',
    'PROTOCOL_ERROR',
    'PROCESS_CRASHED',
    'PROCESS_TIMEOUT',
    'TIMEOUT',
    'IO_ERROR',
    'LIMIT_EXCEEDED',
    'FILE_INVALID',
    'INVALID_CONFIG',
  ]
  return appError('INTERNAL_SERVER_ERROR', undefined, {
    retryable: false,
    why: known.includes(String(code)) ? '文件处理失败 ' + String(code) : '文件处理异常',
  })
}

async function* batches(
  input: Input,
  file: FileHandle,
  csv: CsvService['Service'],
  signal: AbortSignal,
): AsyncGenerator<SpreadsheetBatch> {
  const { sizeBytes, policy } = input
  let headers: Row | undefined
  if (input.format === 'csv') {
    for await (const event of readCsvSource(
      csv,
      file.createReadStream({ start: 0, autoClose: false, signal }),
      policy,
      signal,
    )) {
      if (event.kind === 'header') {
        headers = event.fields
        yield { headers, sheet: 'csv', rows: [] }
      } else if (headers) {
        yield { headers, sheet: 'csv', rows: event.rows }
      }
    }
  } else {
    const limits = limitsFor(policy, sizeBytes)
    let ordinal = 0
    for await (const batch of readRows(
      file.createReadStream({ start: 0, autoClose: false, signal }),
      {
        signal,
        limits,
        sheet: { index: 0 },
        values: 'display',
      },
    )) {
      const rows = []
      for (const row of batch.rows) {
        if (!row.fields.some((cell) => cell.trim())) {
          continue
        }
        if (!headers) {
          headers = row.fields
          continue
        }
        const fields = [...row.fields]
        while (fields.length < headers.length) {
          fields.push('')
        }
        ordinal++
        if (policy.maxRows !== undefined && ordinal > policy.maxRows) {
          throw appError('UNPROCESSABLE_ENTITY', { reason: '导入记录超过业务配额' })
        }
        rows.push({ fields, line: row.line, ordinal })
      }
      if (headers) {
        yield { headers, sheet: batch.sheet.name, rows }
      }
    }
  }
  if (!headers) {
    throw appError('UNPROCESSABLE_ENTITY', { reason: '导入文件缺少表头' })
  }
}

// 写入前解除目录项，进程崩溃后内核也会释放私有源。接管须在首笔业务写入前核对全文件摘要。
export const readSpreadsheet = Effect.fnUntraced(function* <R>(
  input: Input,
  consume: (batch: SpreadsheetBatch) => Effect.Effect<void, AppError, R>,
) {
  const storage = yield* StorageService
  const csv = yield* CsvService
  const { sizeBytes, objectKey, versionId, etag, policy, snapshotKey } = input
  if (sizeBytes < 1 || sizeBytes > Math.min(policy.maxInputBytes, policy.maxTempBytes)) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '源文件大小不符合处理预算' })
  }
  if (!snapshotKey && !input.checksumSha256) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '缺少已验证的快照摘要' })
  }
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), 'verluma-source-')), catch: failure }),
    (dir) =>
      Effect.gen(function* () {
        const path = join(dir, 'source')
        const file = yield* Effect.acquireRelease(
          Effect.tryPromise({ try: () => open(path, 'wx+', 0o600), catch: failure }),
          (handle) => Effect.promise(() => handle.close()),
        )
        yield* Effect.tryPromise({ try: () => unlink(path), catch: failure })
        const checksumSha256 = yield* storage.downloadTo({
          objectKey,
          sizeBytes,
          versionId,
          etag,
          maxBytes: Math.min(policy.maxInputBytes, policy.maxTempBytes),
          write: (chunk, signal) => file.writeFile(chunk, { signal }),
        })
        if (input.checksumSha256 !== undefined && checksumSha256 !== input.checksumSha256) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '源文件摘要已变更' })
        }
        const snapshot = snapshotKey
          ? yield* storage.stage({
              objectKey: snapshotKey,
              maxBytes: policy.maxInputBytes,
              mimeType: 'application/octet-stream',
              produce: async (write, signal) => {
                for await (const chunk of file.createReadStream({
                  start: 0,
                  autoClose: false,
                  signal,
                })) {
                  await write(chunk, signal)
                }
              },
            })
          : { objectKey, sizeBytes, versionId, etag, checksumSha256 }
        if (snapshot.checksumSha256 !== checksumSha256 || snapshot.sizeBytes !== sizeBytes) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '私有快照校验失败' })
        }
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const controller = new AbortController()
            return { controller, iterator: batches(input, file, csv, controller.signal) }
          }),
          ({ controller, iterator }) =>
            Effect.gen(function* () {
              for (;;) {
                const next = yield* Effect.tryPromise({
                  try: async (signal) => {
                    const abort = () => controller.abort()
                    signal.addEventListener('abort', abort, { once: true })
                    try {
                      return await iterator.next()
                    } finally {
                      signal.removeEventListener('abort', abort)
                    }
                  },
                  catch: (error) => failure(error, policy),
                })
                if (next.done) {
                  break
                }
                yield* consume(next.value)
              }
            }),
          ({ controller, iterator }) =>
            Effect.promise(async () => {
              controller.abort()
              await iterator.return(undefined)
            }),
        )
        return snapshot
      }).pipe(Effect.scoped),
    (dir) => Effect.promise(() => rm(dir, { force: true, recursive: true })),
  )
})

function sheetName(value: string) {
  const cleaned = Array.from(value.replace(/[\\/[\]:*?]/gu, '').trim())
    .slice(0, 31)
    .join('')
  const name = cleaned
    .slice(0, 31)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .replace(/^'+|'+$/gu, '')
    .trim()
  return name || 'Sheet1'
}

async function encode(
  csv: CsvService['Service'],
  input: Output,
  sink: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
) {
  const { format, sheets, policy } = input
  // 编码器可能包装下游异常，须把存储失败交还存储层分类，不能当作确定性的格式错误。
  let sinkFailure: { cause: unknown } | undefined
  const write = async (bytes: Uint8Array, active: AbortSignal) => {
    try {
      await sink(bytes, active)
    } catch (cause) {
      sinkFailure = { cause }
      throw cause
    }
  }
  try {
    if (format === 'xlsx') {
      const limits = limitsFor(policy)
      await writeRows({
        limits,
        signal,
        sheets: sheets.map((sheet) => ({
          name: sheetName(sheet.name),
          columns: sheet.headers.map((header) => ({ header })),
          rows: sheet.rows,
        })),
        output: { write },
      })
    } else {
      const first = sheets[0]
      if (!first || sheets.length !== 1) {
        throw new Error('CSV 仅支持单表')
      }
      const rows = async function* () {
        yield* first.rows
      }
      for await (const chunk of encodeCsvSource(csv, first.headers, rows(), policy, signal)) {
        await write(chunk, signal)
      }
    }
  } catch (error) {
    if (sinkFailure) {
      throw sinkFailure.cause
    }
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'QUEUE_FULL' || error.code === 'QUEUE_TIMEOUT')
    ) {
      throw new CapacityUnavailable({ message: '文件处理容量暂时不足' })
    }
    throw failure(error)
  }
}

export const writeSpreadsheet = Effect.fnUntraced(function* (
  input: Output & { objectKey: string },
) {
  const csv = yield* CsvService
  const storage = yield* StorageService
  return yield* storage.stage({
    objectKey: input.objectKey,
    maxBytes: input.policy.maxOutputBytes,
    mimeType: spreadsheetFormats[input.format].mimeType,
    produce: (write, signal) => encode(csv, input, write, signal),
  })
})

// 编码器只在需要下一页时发出一次请求，数据库读取始终在原 Fiber 中串行执行。
export const writePagedSpreadsheet = Effect.fnUntraced(function* <R>(
  input: Omit<Output, 'sheets'> & { objectKey: string; name: string; headers: Row },
  load: () => Effect.Effect<Page, AppError, R>,
) {
  const request = () => Promise.withResolvers<((page: Page) => void) | null>()
  let demand = request()
  let pending: ((page: Page) => void) | undefined
  const state = { closed: false }
  const isClosed = () => state.closed
  async function* rows() {
    while (!isClosed()) {
      const response = Promise.withResolvers<Page>()
      pending = response.resolve
      demand.resolve(response.resolve)
      // oxlint-disable-next-line no-await-in-loop -- 只允许一页未确认数据
      const page = await response.promise
      if (isClosed() || page.length === 0) {
        return
      }
      yield* page
    }
  }
  const writer = writeSpreadsheet({
    ...input,
    sheets: [{ name: input.name, headers: input.headers, rows: rows() }],
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        state.closed = true
        demand.resolve(null)
      }),
    ),
  )
  return yield* Effect.acquireUseRelease(
    Effect.forkChild(writer),
    (fiber) =>
      Effect.gen(function* () {
        while (!isClosed()) {
          const send = yield* Effect.promise(() => demand.promise)
          if (!send || isClosed()) {
            break
          }
          demand = request()
          send(yield* load())
        }
        return yield* Fiber.join(fiber)
      }),
    (fiber, exit) =>
      Effect.gen(function* () {
        state.closed = true
        if (Exit.isFailure(exit)) {
          pending?.([])
          yield* Fiber.interrupt(fiber)
        }
      }),
  )
})

// 仅用于固定版本的空白模板，按 Scope 限制缓存生命周期。
export const spreadsheetTemplate = Effect.fnUntraced(function* (input: Output) {
  const csv = yield* CsvService
  const key = JSON.stringify([1, input.format, input.policy, input.sheets])
  const cached = csv.templates.get(key)
  if (cached) {
    return Uint8Array.from(cached)
  }
  const bytes = yield* Effect.tryPromise({
    try: async (signal) => {
      const chunks: Buffer[] = []
      let length = 0
      await encode(
        csv,
        input,
        async (chunk) => {
          length += chunk.length
          if (length > 1024 * 1024) {
            throw new Error('模板超限')
          }
          chunks.push(Buffer.from(chunk))
        },
        signal,
      )
      return Buffer.concat(chunks)
    },
    catch: (error) => (error instanceof CapacityUnavailable ? error : failure(error)),
  })
  if (csv.templates.size >= 2) {
    csv.templates.clear()
  }
  csv.templates.set(key, bytes)
  return Uint8Array.from(bytes)
})

/** 版本对象按已登记版本签发，无版本对象在签发前必须再次匹配长度和可信 ETag。 */
export const verifyStoredArtifact = Effect.fnUntraced(function* (file: {
  objectKey: string
  sizeBytes: number
  versionId: string | null
  etag: string | null
}) {
  if (file.versionId) {
    return
  }
  const etag = strongObjectEtag(file.etag)
  if (!etag) {
    return yield* objectVersionConflict()
  }
  const storage = yield* StorageService
  const head = yield* storage.headObject(file.objectKey)
  if (!head || head.contentLength !== file.sizeBytes || strongObjectEtag(head.etag) !== etag) {
    return yield* objectVersionConflict()
  }
})
