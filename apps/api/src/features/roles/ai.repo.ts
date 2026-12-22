import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { keywordFilter } from '#shared/sql-filters'
import { roles } from '@verluma/db/schema'

export const semanticRolesRepo = Effect.fnUntraced(function* (input: {
  roleCode?: string
  roleName?: string
}) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: roles.id, name: roles.name, code: roles.code })
      .from(roles)
      .where(
        and(
          isNull(roles.deletedAt),
          eq(roles.status, 'active'),
          input.roleCode ? eq(roles.code, input.roleCode) : undefined,
          keywordFilter(input.roleName, [roles.name]),
        ),
      )
      .orderBy(desc(eq(roles.name, input.roleName ?? '')), asc(roles.name), asc(roles.id))
      .limit(6),
  )
})
