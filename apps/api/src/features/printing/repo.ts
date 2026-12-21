import { and, asc, eq, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { DICT_ITEMS_PDF_LIMIT } from '@verluma/contract'
import { dictItems, dictTypes } from '@verluma/db/schema'

// 字典是全局配置，沿用管理端可见性。软删过滤放在连接条件，保留空字典。
export const readDictItemsPdfRepo = Effect.fnUntraced(function* (dictTypeId: string) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        name: dictTypes.name,
        code: dictTypes.code,
        status: dictTypes.status,
        item: { label: dictItems.label, value: dictItems.value, status: dictItems.status },
      })
      .from(dictTypes)
      .leftJoin(dictItems, and(eq(dictItems.dictTypeId, dictTypes.id), isNull(dictItems.deletedAt)))
      .where(and(eq(dictTypes.id, dictTypeId), isNull(dictTypes.deletedAt)))
      .orderBy(asc(dictItems.sortOrder), asc(dictItems.id))
      .limit(DICT_ITEMS_PDF_LIMIT + 1),
  )
})
