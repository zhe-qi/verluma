import { and, inArray, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { departments } from '@verluma/db/schema'

/** 在调用方的写事务中持有共享行锁，避免校验后的部门在提交前被软删除。 */
export const lockReferencedDepartments = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(and(inArray(departments.id, [...ids]), isNull(departments.deletedAt)))
      .for('share'),
  )
})
