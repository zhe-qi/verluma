import { and, asc, count, desc, eq, getColumns, gte, ilike, lt } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import { escapeLike, type ListWatermarkRecordsInput, type WatermarkScene } from '@verluma/contract'
import { departments, exportJobs, users, watermarkRecords } from '@verluma/db/schema'

import { type LookupWatermarkQuery } from './logic.ts'

const WATERMARK_SORT_COLUMNS = {
  issuedAt: watermarkRecords.issuedAt,
  payloadId: watermarkRecords.payloadId,
  scene: watermarkRecords.scene,
} as const

const WATERMARK_DETAIL_PROJECTION = {
  ...getColumns(watermarkRecords),
  exportJobId: exportJobs.id,
  userName: users.name,
  username: users.username,
  userEmail: users.email,
  departmentName: departments.name,
} as const

export const insertWatermarkRecordRepo = Effect.fnUntraced(function* (input: {
  readonly traceCode: string
  readonly scene: WatermarkScene
  readonly userId: string | null
  readonly departmentId: string | null
  readonly pagePath: string
  readonly sessionId: string | null
  readonly traceId: string
  readonly ipAddress: string | null
  readonly userAgent: string | null
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .insert(watermarkRecords)
      .values({
        traceCode: input.traceCode,
        scene: input.scene,
        userId: input.userId,
        departmentId: input.departmentId,
        pagePath: input.pagePath,
        sessionId: input.sessionId,
        traceId: input.traceId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        issuedAt: now,
        createdAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '水印追踪记录')
})

export const findWatermarkByTraceCodeRepo = Effect.fnUntraced(function* (traceCode: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        id: watermarkRecords.id,
        userId: watermarkRecords.userId,
        traceCode: watermarkRecords.traceCode,
        payloadId: watermarkRecords.payloadId,
      })
      .from(watermarkRecords)
      .where(eq(watermarkRecords.traceCode, traceCode))
      .limit(1),
  )
  return rows[0] ?? null
})

export const attachWatermarkFileSha256Repo = Effect.fnUntraced(function* (
  watermarkRecordId: string,
  fileSha256: string,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .update(watermarkRecords)
      .set({ fileSha256 })
      .where(eq(watermarkRecords.id, watermarkRecordId))
      .returning({ id: watermarkRecords.id }),
  )
  return rows.length > 0
})

export const lookupWatermarkDetailRepo = Effect.fnUntraced(function* (query: LookupWatermarkQuery) {
  const db = yield* DbService
  const whereClause = match(query)
    .with({ kind: 'traceCode' }, ({ value }) => eq(watermarkRecords.traceCode, value))
    .with({ kind: 'payloadId' }, ({ value }) => eq(watermarkRecords.payloadId, value))
    .with({ kind: 'fileSha256' }, ({ value }) => eq(watermarkRecords.fileSha256, value))
    .exhaustive()

  const rows = yield* db.use((d) =>
    d
      .select(WATERMARK_DETAIL_PROJECTION)
      .from(watermarkRecords)
      .leftJoin(users, eq(watermarkRecords.userId, users.id))
      .leftJoin(departments, eq(watermarkRecords.departmentId, departments.id))
      .leftJoin(exportJobs, eq(exportJobs.watermarkRecordId, watermarkRecords.id))
      .where(whereClause)
      .orderBy(desc(watermarkRecords.issuedAt), desc(watermarkRecords.id))
      .limit(1),
  )
  return rows[0] ?? null
})

export const listWatermarkDetailsRepo = Effect.fnUntraced(function* (
  input: ListWatermarkRecordsInput,
) {
  const db = yield* DbService
  const tracePrefix = input.traceCode?.trim().toUpperCase()
  const whereClause = and(
    input.scene ? eq(watermarkRecords.scene, input.scene) : undefined,
    input.userId ? eq(watermarkRecords.userId, input.userId) : undefined,
    tracePrefix ? ilike(watermarkRecords.traceCode, `${escapeLike(tracePrefix)}%`) : undefined,
    input.startAt
      ? gte(watermarkRecords.issuedAt, Temporal.Instant.from(input.startAt))
      : undefined,
    input.endAt ? lt(watermarkRecords.issuedAt, Temporal.Instant.from(input.endAt)) : undefined,
    keywordFilter(input.keyword, [
      watermarkRecords.traceCode,
      watermarkRecords.pagePath,
      watermarkRecords.ipAddress,
      watermarkRecords.fileSha256,
      users.name,
      users.username,
    ]),
  )
  const orderCol = WATERMARK_SORT_COLUMNS[input.sortBy ?? 'issuedAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: WATERMARK_DETAIL_PROJECTION,
        totalCount: windowTotalCountSql(),
      })
      .from(watermarkRecords)
      .leftJoin(users, eq(watermarkRecords.userId, users.id))
      .leftJoin(departments, eq(watermarkRecords.departmentId, departments.id))
      .leftJoin(exportJobs, eq(exportJobs.watermarkRecordId, watermarkRecords.id))
      .where(whereClause)
      .orderBy(orderExpr, asc(watermarkRecords.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) =>
        d
          .select({ total: count() })
          .from(watermarkRecords)
          .leftJoin(users, eq(watermarkRecords.userId, users.id))
          .where(whereClause),
      )
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})
