import { and, asc, count, desc, eq, isNull } from 'drizzle-orm'
import { Clock, Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  DICT_ITEM_PATCH_FIELDS,
  DICT_TYPE_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateDictItemInput,
  type CreateDictTypeInput,
  type ListDictItemsInput,
  type ListDictTypesInput,
  type UpdateDictItemInput,
  type UpdateDictTypeInput,
} from '@verluma/contract'
import { dictItems, dictTypes } from '@verluma/db/schema'

const DICT_TYPE_SORT_COLUMNS = {
  code: dictTypes.code,
  name: dictTypes.name,
  createdAt: dictTypes.createdAt,
  updatedAt: dictTypes.updatedAt,
  sortOrder: dictTypes.sortOrder,
} as const

const DICT_ITEM_SORT_COLUMNS = {
  value: dictItems.value,
  label: dictItems.label,
  createdAt: dictItems.createdAt,
  sortOrder: dictItems.sortOrder,
} as const

export const listDictTypesRepo = Effect.fnUntraced(function* (input: ListDictTypesInput) {
  const db = yield* DbService

  const whereClause = and(
    isNull(dictTypes.deletedAt),
    input.status ? eq(dictTypes.status, input.status) : undefined,
    keywordFilter(input.keyword, [dictTypes.code, dictTypes.name]),
  )
  const orderCol = DICT_TYPE_SORT_COLUMNS[input.sortBy ?? 'sortOrder']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: dictTypes,
        totalCount: windowTotalCountSql(),
      })
      .from(dictTypes)
      .where(whereClause)
      .orderBy(orderExpr, asc(dictTypes.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(dictTypes).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const findDictTypeByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(dictTypes)
      .where(and(eq(dictTypes.id, id), isNull(dictTypes.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

export const lockActiveDictTypeRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ code: dictTypes.code })
      .from(dictTypes)
      .where(and(eq(dictTypes.id, id), eq(dictTypes.status, 'active'), isNull(dictTypes.deletedAt)))
      .for('share'),
  )
  return row ?? null
})

export const findPublicDictByCodeRepo = Effect.fnUntraced(function* (code: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ dict: dictTypes, item: dictItems })
      .from(dictTypes)
      .leftJoin(
        dictItems,
        and(
          eq(dictItems.dictTypeId, dictTypes.id),
          eq(dictItems.status, 'active'),
          isNull(dictItems.deletedAt),
        ),
      )
      .where(
        and(
          eq(dictTypes.code, code),
          eq(dictTypes.isPublic, true),
          eq(dictTypes.status, 'active'),
          isNull(dictTypes.deletedAt),
        ),
      )
      .orderBy(asc(dictItems.sortOrder), asc(dictItems.id)),
  )
  const dict = rows[0]?.dict
  return dict ? { dict, items: rows.flatMap(({ item }) => (item ? [item] : [])) } : null
})

export const createDictTypeRepo = Effect.fnUntraced(function* (
  input: CreateDictTypeInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .insert(dictTypes)
      .values({
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        isPublic: input.isPublic,
        status: input.status,
        sortOrder: input.sortOrder,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '字典类型')
})

export const updateDictTypeRepo = Effect.fnUntraced(function* (
  input: UpdateDictTypeInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  // 字段白名单由 DICT_TYPE_PATCH_FIELDS 单点维护（与契约 .refine 共用）；undefined 缺席、null 保留用于清空可空列
  const patch = {
    ...pickProvidedPatch(input, DICT_TYPE_PATCH_FIELDS),
    updatedBy: actorId,
    updatedAt: now,
  }

  const rows = yield* db.use((d) =>
    d
      .update(dictTypes)
      .set(patch)
      .where(and(eq(dictTypes.id, input.id), isNull(dictTypes.deletedAt)))
      .returning(),
  )
  return rows[0] ?? null
})

/** 由外层 `service.ts` 统一持有事务边界，repo 内不重开嵌套 `SAVEPOINT` */
export const softDeleteDictTypeRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .update(dictTypes)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(dictTypes.id, id), isNull(dictTypes.deletedAt)))
      .returning({ id: dictTypes.id }),
  )
  const deleted = rows[0]
  if (!deleted) {
    return null
  }
  // 同步软删除归属该字典类型的全部活跃字典项，避免留下孤儿项
  yield* db.use((d) =>
    d
      .update(dictItems)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(dictItems.dictTypeId, id), isNull(dictItems.deletedAt))),
  )
  return deleted
})

export const listDictItemsRepo = Effect.fnUntraced(function* (input: ListDictItemsInput) {
  const db = yield* DbService

  const whereClause = and(
    eq(dictItems.dictTypeId, input.dictTypeId),
    isNull(dictItems.deletedAt),
    input.status ? eq(dictItems.status, input.status) : undefined,
    keywordFilter(input.keyword, [dictItems.value, dictItems.label]),
  )
  const orderCol = DICT_ITEM_SORT_COLUMNS[input.sortBy ?? 'sortOrder']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const rawEntries = yield* db.use((d) =>
    d
      .select({
        item: dictItems,
        dictCode: dictTypes.code,
        totalCount: windowTotalCountSql(),
      })
      .from(dictItems)
      .innerJoin(dictTypes, eq(dictItems.dictTypeId, dictTypes.id))
      .where(whereClause)
      .orderBy(orderExpr, asc(dictItems.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    rawEntries.map((entry) => ({
      row: { item: entry.item, dictCode: entry.dictCode },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) => d.select({ total: count() }).from(dictItems).where(whereClause))
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const createDictItemRepo = Effect.fnUntraced(function* (
  input: CreateDictItemInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .insert(dictItems)
      .values({
        dictTypeId: input.dictTypeId,
        value: input.value,
        label: input.label,
        description: input.description ?? null,
        status: input.status,
        sortOrder: input.sortOrder,
        isDefault: input.isDefault,
        extra: input.extra ?? null,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  return yield* requireReturningRow(rows, '字典项')
})

export const findDictItemByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ item: dictItems, dictCode: dictTypes.code })
      .from(dictItems)
      .innerJoin(dictTypes, eq(dictItems.dictTypeId, dictTypes.id))
      .where(and(eq(dictItems.id, id), isNull(dictItems.deletedAt), isNull(dictTypes.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

export const updateDictItemRepo = Effect.fnUntraced(function* (
  input: UpdateDictItemInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  // 字段白名单由 DICT_ITEM_PATCH_FIELDS 单点维护（与契约 .refine 共用）；undefined 缺席、null 保留用于清空可空列
  const patch = {
    ...pickProvidedPatch(input, DICT_ITEM_PATCH_FIELDS),
    updatedBy: actorId,
    updatedAt: now,
  }

  const rows = yield* db.use((d) =>
    d
      .update(dictItems)
      .set(patch)
      .where(and(eq(dictItems.id, input.id), isNull(dictItems.deletedAt)))
      .returning(),
  )
  return rows[0] ?? null
})

export const softDeleteDictItemRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .update(dictItems)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(dictItems.id, id), isNull(dictItems.deletedAt)))
      .returning({ id: dictItems.id }),
  )
  return rows[0] ?? null
})
