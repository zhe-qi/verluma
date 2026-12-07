import { and, asc, count, desc, eq, isNull, ne, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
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

/**
 * 公开字典匿名入口的护栏上限：公开读取既无认证也无分页，海量字典项会同时撑爆 PG 内存、进程堆与响应体。
 * 条数上限在 SQL 层直接截断；字节预算兜住单条超大的扩展 JSON，模板使用者可按自有字典规模调整。
 */
export const PUBLIC_DICT_MAX_ITEMS = 200
export const PUBLIC_DICT_MAX_BYTES = 256 * 1024

const utf8Encoder = new TextEncoder()

/**
 * 按 UTF-8 计算字典项的序列化体积。入参是数据库行而非最终 DTO，行字段是公开投影的超集，
 * 因此该值只会高估响应体，不会把已经超限的字典放行。
 */
function utf8Bytes(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength
}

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

/**
 * 写路径按主键读取未删除字典类型并加 `FOR NO KEY UPDATE` 行锁，
 * 串行化并发更新/软删除以保证审计前值链连续；同时保持 `dictTypes` 在先的全局锁序避免死锁。
 */
export const findDictTypeForWriteRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select()
      .from(dictTypes)
      .where(and(eq(dictTypes.id, id), isNull(dictTypes.deletedAt)))
      .for('no key update'),
  )
  return row ?? null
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

export const lockDictTypeForMoveRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: dictTypes.id, code: dictTypes.code })
      .from(dictTypes)
      .where(and(eq(dictTypes.id, id), isNull(dictTypes.deletedAt)))
      .for('no key update'),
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
      .orderBy(asc(dictItems.sortOrder), asc(dictItems.id))
      // 多取一行用于判定是否超出条数上限，避免为判定再发一次 COUNT 查询
      .limit(PUBLIC_DICT_MAX_ITEMS + 1),
  )
  if (rows.length > PUBLIC_DICT_MAX_ITEMS) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `公开字典「${code}」的启用字典项超过 ${PUBLIC_DICT_MAX_ITEMS} 条上限`,
    })
  }

  const declared = rows[0]?.dict
  if (!declared) {
    return null
  }
  const items = rows.flatMap(({ item }) => (item ? [item] : []))
  const bytes = utf8Bytes(items)
  if (bytes > PUBLIC_DICT_MAX_BYTES) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `公开字典「${code}」序列化后约 ${bytes} 字节，超过 ${PUBLIC_DICT_MAX_BYTES} 字节上限`,
    })
  }
  return { dict: declared, items }
})

export const createDictTypeRepo = Effect.fnUntraced(function* (
  input: CreateDictTypeInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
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
  const now = yield* currentInstant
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
  const now = yield* currentInstant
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

export const findDictCodeRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ code: dictTypes.code })
      .from(dictTypes)
      .where(and(eq(dictTypes.id, id), isNull(dictTypes.deletedAt))),
  )
  return row?.code ?? null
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

  const entries = yield* db.use((d) =>
    d
      .select({
        row: dictItems,
        totalCount: windowTotalCountSql(),
      })
      .from(dictItems)
      .where(whereClause)
      .orderBy(orderExpr, asc(dictItems.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(dictItems).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const listDictItemOrderRepo = Effect.fnUntraced(function* (dictTypeId: string) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: dictItems.id, sortOrder: dictItems.sortOrder })
      .from(dictItems)
      .where(and(eq(dictItems.dictTypeId, dictTypeId), isNull(dictItems.deletedAt)))
      .orderBy(asc(dictItems.sortOrder), asc(dictItems.id)),
  )
})

export const writeDictItemOrderRepo = Effect.fnUntraced(function* (
  dictTypeId: string,
  orderedIds: readonly string[],
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  // 用连续序号固定新顺序，同时跳过序号已经正确的行。
  const sortOrder = sql<number>`(item_order.ordinality - 1)::integer`
  yield* db.use((d) =>
    d
      .update(dictItems)
      .set({ sortOrder, updatedBy: actorId, updatedAt: now })
      .from(
        sql`unnest(${sql.param(orderedIds)}::uuid[]) with ordinality as item_order(id, ordinality)`,
      )
      .where(
        and(
          eq(dictItems.dictTypeId, dictTypeId),
          isNull(dictItems.deletedAt),
          eq(dictItems.id, sql`item_order.id`),
          ne(dictItems.sortOrder, sortOrder),
        ),
      ),
  )
})

export const createDictItemRepo = Effect.fnUntraced(function* (
  input: CreateDictItemInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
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

export const findDictItemForWriteRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const liveItem = and(eq(dictItems.id, id), isNull(dictItems.deletedAt))
  // 所有子项写入先锁父记录；等待排序事务提交后，再读取最新子项作为审计前值。
  const [parent] = yield* db.use((d) =>
    d
      .select({ code: dictTypes.code })
      .from(dictTypes)
      .where(
        and(
          eq(dictTypes.id, d.select({ id: dictItems.dictTypeId }).from(dictItems).where(liveItem)),
          isNull(dictTypes.deletedAt),
        ),
      )
      .for('share'),
  )
  if (!parent) {
    return null
  }
  const [item] = yield* db.use((d) =>
    d.select().from(dictItems).where(liveItem).for('no key update'),
  )
  return item ? { item, dictCode: parent.code } : null
})

export const updateDictItemRepo = Effect.fnUntraced(function* (
  input: UpdateDictItemInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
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
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(dictItems)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(and(eq(dictItems.id, id), isNull(dictItems.deletedAt)))
      .returning({ id: dictItems.id }),
  )
  return rows[0] ?? null
})

/**
 * 读取 AI 写提案的目标字典项及冻结前值。
 * 审批等待期间需要锁行核对漂移，因此 `lock` 为真时按父项 `share`、子项 `update` 的既有锁序加锁。
 */
export const proposalDictItemRepo = Effect.fnUntraced(function* (id: string, lock: boolean) {
  const db = yield* DbService
  const liveItem = and(eq(dictItems.id, id), isNull(dictItems.deletedAt))
  // 与字典业务写路径保持父项在先的锁序，避免排序与审批互相等待。
  if (lock) {
    const [parent] = yield* db.use((d) =>
      d
        .select({ id: dictTypes.id })
        .from(dictTypes)
        .where(
          and(
            eq(
              dictTypes.id,
              d.select({ id: dictItems.dictTypeId }).from(dictItems).where(liveItem),
            ),
            isNull(dictTypes.deletedAt),
          ),
        )
        .for('share'),
    )
    if (!parent) {
      return undefined
    }
  }
  const [row] = yield* db.use((d) => {
    const q = d
      .select({ item: dictItems })
      .from(dictItems)
      .innerJoin(dictTypes, eq(dictTypes.id, dictItems.dictTypeId))
      .where(and(liveItem, isNull(dictTypes.deletedAt)))
    return lock ? q.for('update', { of: dictItems }) : q
  })
  return row?.item
})

/**
 * 判断 AI 写提案能否在指定字典类型下新增字典项：父类型必须启用且未删除，同类型内字典项值不得重复。
 * `lock` 为真时锁父类型行，串行化审批等待期间的并发新增。
 */
export const canCreateProposalDictItemRepo = Effect.fnUntraced(function* (
  typeId: string,
  value: string,
  lock: boolean,
) {
  const db = yield* DbService
  const [parent] = yield* db.use((d) => {
    const q = d
      .select({ id: dictTypes.id })
      .from(dictTypes)
      .where(
        and(eq(dictTypes.id, typeId), eq(dictTypes.status, 'active'), isNull(dictTypes.deletedAt)),
      )
    return lock ? q.for('update') : q
  })
  if (!parent) {
    return false
  }
  const [existing] = yield* db.use((d) =>
    d
      .select({ id: dictItems.id })
      .from(dictItems)
      .where(
        and(
          eq(dictItems.dictTypeId, typeId),
          eq(dictItems.value, value),
          isNull(dictItems.deletedAt),
        ),
      )
      .limit(1),
  )
  return !existing
})
