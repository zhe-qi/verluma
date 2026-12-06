import { and, asc, count, desc, eq, gt, lt, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { LOG_RETENTION_KEYS } from '#shared/log-retention'
import { outcome } from '#shared/outcome'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  PARAM_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateParamInput,
  type ListParamsCursorInput,
  type ListParamsInput,
  type PublicParamsInput,
  type UpdateParamInput,
} from '@verluma/contract'
import { params } from '@verluma/db/schema'

import { type DecodedParamCursor } from './logic.ts'

/** 种子预置参数需要一直可用，授权用户仍可通过更新入口调整参数值。 */
const REQUIRED_PRESET_PARAM_KEYS = [
  'sys.site_name',
  'sys.upload_max_mb',
  ...Object.values(LOG_RETENTION_KEYS),
  'sys.login_max_failures',
  'sys.login_lock_minutes',
]

const PARAM_SORT_COLUMNS = {
  key: params.key,
  name: params.name,
  createdAt: params.createdAt,
  updatedAt: params.updatedAt,
} as const

const PARAM_CURSOR_SORT_COLUMNS = {
  key: params.key,
  createdAt: params.createdAt,
} as const

export const listPublicParamsRepo = Effect.fnUntraced(function* (input: PublicParamsInput) {
  const db = yield* DbService
  return yield* db.use((d) => {
    const query = d
      .select({
        key: params.key,
        value: params.value,
        valueType: params.valueType,
      })
      .from(params)
      .where(
        and(
          sql`${params.isPublic}`,
          input.cursor === undefined ? undefined : gt(params.key, input.cursor),
        ),
      )
      .orderBy(asc(params.key))
    return input.limit === undefined ? query : query.limit(input.limit + 1)
  })
})

export const listParamsOffsetRepo = Effect.fnUntraced(function* (input: ListParamsInput) {
  const db = yield* DbService

  // isPublic 是布尔列，false 本身就是有效筛选，必须用 `=== undefined` 而非 truthy 判断
  const whereClause = and(
    input.valueType ? eq(params.valueType, input.valueType) : undefined,
    input.isPublic === undefined ? undefined : eq(params.isPublic, input.isPublic),
    keywordFilter(input.keyword, [params.key, params.name]),
  )
  const orderCol = PARAM_SORT_COLUMNS[input.sortBy ?? 'key']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: params,
        totalCount: windowTotalCountSql(),
      })
      .from(params)
      .where(whereClause)
      .orderBy(orderExpr, asc(params.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(params).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

/**
 * keyset 分页谓词：按排序键与 id 拼「(sortByVal, id) 严格前/后于游标」的复合条件。
 * 游标缺失时返回 `undefined`，交给 `and()` 丢弃，调用方无需再写 `if`；
 * 时间游标已由 `parseParamCursor()` 解析为 `Temporal.Instant`，此处不再做兜底解析。
 */
function cursorFilter(
  input: ListParamsCursorInput,
  decodedCursor: DecodedParamCursor | null,
): SQL | undefined {
  if (!decodedCursor) {
    return undefined
  }
  const isDesc = input.sortOrder === 'desc'
  if (decodedCursor.sortBy === 'key') {
    const val = decodedCursor.value
    return isDesc
      ? or(lt(params.key, val), and(eq(params.key, val), lt(params.id, decodedCursor.id)))
      : or(gt(params.key, val), and(eq(params.key, val), gt(params.id, decodedCursor.id)))
  }
  const instant = decodedCursor.value
  return isDesc
    ? or(
        lt(params.createdAt, instant),
        and(eq(params.createdAt, instant), lt(params.id, decodedCursor.id)),
      )
    : or(
        gt(params.createdAt, instant),
        and(eq(params.createdAt, instant), gt(params.id, decodedCursor.id)),
      )
}

export const listParamsCursorRepo = Effect.fnUntraced(function* (
  input: ListParamsCursorInput,
  decodedCursor: DecodedParamCursor | null,
) {
  const db = yield* DbService

  const whereClause = and(
    input.valueType ? eq(params.valueType, input.valueType) : undefined,
    keywordFilter(input.keyword, [params.key, params.name]),
    cursorFilter(input, decodedCursor),
  )
  const isDesc = input.sortOrder === 'desc'
  const primaryCol = PARAM_CURSOR_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const primaryOrder = isDesc ? desc(primaryCol) : asc(primaryCol)
  const tieOrder = isDesc ? desc(params.id) : asc(params.id)

  return yield* db.use((d) =>
    d
      .select()
      .from(params)
      .where(whereClause)
      .orderBy(primaryOrder, tieOrder)
      .limit(input.limit + 1),
  )
})

export const findParamRepo = Effect.fnUntraced(function* (
  target: { id: string } | { key: string },
  lock = false,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => {
    const query = d
      .select()
      .from(params)
      .where('id' in target ? eq(params.id, target.id) : eq(params.key, target.key))
    return lock ? query.for('update') : query
  })
  return row ?? null
})

export const findParamByKeyRepo = (key: string) => findParamRepo({ key })
export const lockParamByIdRepo = (id: string) => findParamRepo({ id }, true)

export const createParamRepo = Effect.fnUntraced(function* (
  input: CreateParamInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .insert(params)
      .values({
        key: input.key,
        name: input.name,
        value: input.value,
        valueType: input.valueType,
        description: input.description ?? null,
        isPublic: input.isPublic,
        isReadonly: input.isReadonly,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '系统参数')
})

export const updateParamRepo = Effect.fnUntraced(function* (
  input: UpdateParamInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  // 字段白名单由 PARAM_PATCH_FIELDS 单点维护（与契约 .refine 共用）；undefined 缺席、null 保留用于清空可空列
  const patch = {
    ...pickProvidedPatch(input, PARAM_PATCH_FIELDS),
    updatedBy: actorId,
    updatedAt: now,
  }

  const rows = yield* db.use((d) =>
    d
      .update(params)
      .set(patch)
      .where(and(eq(params.id, input.id), eq(params.isReadonly, false)))
      .returning(),
  )
  return yield* requireReturningRow(rows, '系统参数')
})

export const deleteParamRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .delete(params)
      .where(
        and(
          eq(params.id, id),
          eq(params.isReadonly, false),
          notInArray(params.key, REQUIRED_PRESET_PARAM_KEYS),
        ),
      )
      .returning(),
  )
  if (rows[0]) {
    return { ...outcome('deleted'), row: rows[0] }
  }

  const [existing] = yield* db.use((d) =>
    d.select({ key: params.key }).from(params).where(eq(params.id, id)).limit(1),
  )
  return existing ? { ...outcome('immutable'), key: existing.key } : outcome('missing')
})
