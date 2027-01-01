import { createHash } from 'node:crypto'

import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { TransferPolicy } from '#infra/transfer-policy'
import { writePagedSpreadsheet } from '#infra/transfer-sheet'
import { currentInstant } from '#shared/current-instant'
import type { DataScopePlan } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import type { UserExportColumn } from '@verluma/contract'

import { exportHeaders, recordExportScope, type ParsedExportFilter } from './logic.ts'
import {
  lockExportRepo,
  openExportProjectionRepo,
  fetchExportProjectionRepo,
  closeExportProjectionRepo,
  appendExportProjectionRepo,
  saveSnapshotRepo,
  exportPageRepo,
  type ExportRow,
} from './repo.ts'

export const snapshotConflict = () =>
  appError('STATE_TRANSITION_CONFLICT', { resource: '导出快照', from: '过期或已变更', to: '发布' })

function fingerprint(job: ExportRow, headers: readonly string[]) {
  const hash = createHash('sha256')
  hash.update(JSON.stringify([1, job.id, job.ownerId, job.jobType, job.format, headers]))
  return {
    add: (ordinal: number, cells: readonly string[]) =>
      hash.update(JSON.stringify([ordinal, cells])),
    finish: (count: number) => 'v1:' + hash.update(JSON.stringify(count)).digest('hex'),
  }
}

export const prepareSnapshot = Effect.fnUntraced(function* (
  job: ExportRow & { attemptId: string },
  policy: TransferPolicy,
  parsed: ParsedExportFilter,
  scope: DataScopePlan,
  columns: readonly UserExportColumn[] | undefined,
  approval: boolean,
) {
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const locked = yield* lockExportRepo(job.id)
      if (
        locked.status !== 'running' ||
        locked.attemptId !== job.attemptId ||
        locked.stage !== 'prepare'
      ) {
        return yield* snapshotConflict()
      }
      const headers = exportHeaders(parsed.kind, columns)
      const hash = fingerprint(job, headers)
      const maxRows = Math.min(
        policy.maxRows ?? Number.MAX_SAFE_INTEGER,
        Math.floor(policy.maxCells / headers.length) - 1,
        spreadsheetFormats[job.format].maxDataRows,
      )
      if (maxRows < 0 || headers.length > policy.maxColumns) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '表头超过冻结预算' })
      }
      yield* openExportProjectionRepo(parsed, scope, maxRows, columns)
      let count = 0
      let bytes = Buffer.byteLength(JSON.stringify(headers))
      for (;;) {
        const page = yield* fetchExportProjectionRepo()
        if (!page.length) {
          break
        }
        for (const row of page) {
          count++
          if (row.cells.length !== headers.length) {
            return yield* snapshotConflict()
          }
          hash.add(count, row.cells)
          bytes += Buffer.byteLength(JSON.stringify(row.cells))
          if (count > maxRows || bytes > policy.maxTempBytes) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: '导出数据超过冻结预算，请缩小范围',
            })
          }
        }
        yield* appendExportProjectionRepo(job.id, count - page.length, page)
      }
      yield* closeExportProjectionRepo()
      const now = yield* currentInstant
      return yield* saveSnapshotRepo(
        job,
        job.attemptId,
        {
          filters: recordExportScope(job.filters, scope),
          headers,
          snapshotDigest: hash.finish(count),
          rowCount: count,
          snapshotExpiresAt: now.add({ hours: 24 }),
        },
        approval,
      )
    }),
  )
})

export const publishSnapshot = Effect.fnUntraced(function* (
  job: ExportRow,
  policy: TransferPolicy,
  objectKey: string,
) {
  const now = yield* currentInstant
  if (
    !job.headers ||
    job.rowCount === null ||
    !job.snapshotDigest ||
    !job.snapshotExpiresAt ||
    Temporal.Instant.compare(job.snapshotExpiresAt, now) <= 0
  ) {
    return yield* snapshotConflict()
  }
  const headers = job.headers
  const hash = fingerprint(job, headers)
  let cursor = 0
  return yield* writePagedSpreadsheet(
    { policy, format: job.format, objectKey, headers, name: job.jobType },
    Effect.fnUntraced(function* () {
      const page = yield* exportPageRepo(job.id, cursor)
      if (!page.length && (cursor !== job.rowCount || hash.finish(cursor) !== job.snapshotDigest)) {
        return yield* snapshotConflict()
      }
      for (const row of page) {
        if (row.ordinal !== ++cursor || row.cells.length !== headers.length) {
          return yield* snapshotConflict()
        }
        hash.add(cursor, row.cells)
      }
      return page.map((row) => row.cells)
    }),
  )
})
