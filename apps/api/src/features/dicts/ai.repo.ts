import { and, eq, gte, isNull, lte } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { dictTypes, dictItems } from '@verluma/db/schema'

/** 只返回本次操作者在任务期间创建且尚未再修改的记录，不把创建人等内部字段加入查询工具。 */
export const findFreshDictCreationRepo = Effect.fnUntraced(function* (
  code: string,
  actorId: string,
  startedAt: Temporal.Instant,
  recordId?: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [row] = yield* db.use((d) =>
    d
      .select({ id: dictTypes.id, code: dictTypes.code })
      .from(dictTypes)
      .where(
        and(
          eq(dictTypes.code, code),
          isNull(dictTypes.deletedAt),
          eq(dictTypes.createdBy, actorId),
          eq(dictTypes.updatedBy, actorId),
          gte(dictTypes.createdAt, startedAt),
          lte(dictTypes.createdAt, now),
          eq(dictTypes.updatedAt, dictTypes.createdAt),
          recordId ? eq(dictTypes.id, recordId) : undefined,
        ),
      )
      .for('share'),
  )
  return row ?? null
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
