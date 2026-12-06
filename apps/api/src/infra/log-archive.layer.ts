import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

import { Context, Effect, Layer } from 'effect'

import { appError, type AppError } from '#shared/errors'

import { StorageService, type StorageServiceShape } from './storage.layer.ts'

export type LogArchiveCategory = 'audit-logs' | 'login-logs'

export interface LogArchiveBatch {
  readonly category: LogArchiveCategory
  readonly records: readonly Readonly<Record<string, unknown>>[]
  readonly archivedAt: Temporal.Instant
}

export interface LogArchiveReceipt {
  readonly location: string
  readonly recordCount: number
  readonly sizeBytes: number
}

export interface LogArchiveAdapter {
  readonly name: string
  readonly archiveBatch: (batch: LogArchiveBatch) => Effect.Effect<LogArchiveReceipt, AppError>
}

export interface LogArchiveServiceShape {
  readonly enabled: boolean
  readonly archiveBatch: (
    batch: LogArchiveBatch,
  ) => Effect.Effect<LogArchiveReceipt | null, AppError>
}

const compress = promisify(gzip)

function serializeRecords(records: LogArchiveBatch['records']): string {
  return records
    .map((record) => {
      const line = JSON.stringify(record)
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- 自定义 toJSON 可返回 undefined，此时整条记录无法编码。
      if (line === undefined) {
        throw new TypeError('归档记录无法序列化为 JSON')
      }
      return line + '\n'
    })
    .join('')
}

export function createS3LogArchiveAdapter(storage: StorageServiceShape): LogArchiveAdapter {
  return {
    name: 's3',
    archiveBatch: Effect.fn('S3LogArchiveAdapter.archiveBatch')(function* (batch: LogArchiveBatch) {
      const { body, objectKey } = yield* Effect.tryPromise({
        try: async () => {
          const { year, month, day } = batch.archivedAt.toZonedDateTimeISO('UTC')
          const datePath = [
            String(year).padStart(4, '0'),
            String(month).padStart(2, '0'),
            String(day).padStart(2, '0'),
          ].join('/')
          const filename = `${batch.archivedAt.epochMilliseconds}-${randomUUID()}.jsonl.gz`
          return {
            objectKey: `archives/${batch.category}/${datePath}/${filename}`,
            body: await compress(serializeRecords(batch.records)),
          }
        },
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, { why: '生成日志归档文件失败', cause }),
      })
      const stored = yield* storage.putObject({ objectKey, mimeType: 'application/gzip', body })
      return {
        location: stored.objectKey,
        recordCount: batch.records.length,
        sizeBytes: stored.sizeBytes,
      }
    }),
  }
}

function makeLogArchiveService(adapter: LogArchiveAdapter | null): LogArchiveServiceShape {
  return {
    enabled: adapter !== null,
    archiveBatch: Effect.fn('LogArchiveService.archiveBatch')(
      function* (batch: LogArchiveBatch) {
        if (!adapter || batch.records.length === 0) {
          return null
        }
        return yield* adapter.archiveBatch(batch)
      },
      Effect.catchDefect((cause) =>
        appError('INTERNAL_SERVER_ERROR', undefined, { why: '日志归档适配器执行失败', cause }),
      ),
    ),
  }
}

export class LogArchiveService extends Context.Service<LogArchiveService, LogArchiveServiceShape>()(
  '@verluma/api/LogArchiveService',
) {
  static readonly layerDisabled = Layer.succeed(LogArchiveService, makeLogArchiveService(null))

  static readonly layerS3 = Layer.effect(
    LogArchiveService,
    Effect.gen(function* () {
      return makeLogArchiveService(createS3LogArchiveAdapter(yield* StorageService))
    }),
  )

  static layerAdapter(adapter: LogArchiveAdapter) {
    return Layer.succeed(LogArchiveService, makeLogArchiveService(adapter))
  }

  static layerStub(captured?: LogArchiveBatch[]) {
    return LogArchiveService.layerAdapter({
      name: 'stub',
      archiveBatch: (batch) =>
        Effect.sync(() => {
          const sizeBytes = Buffer.byteLength(serializeRecords(batch.records))
          const location = `stub://${batch.category}/${randomUUID()}`
          captured?.push(batch)
          return { location, recordCount: batch.records.length, sizeBytes }
        }),
    })
  }
}
