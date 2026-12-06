import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm'

import { notices } from '@verluma/db/schema'

export interface NoticeVisibilityContext {
  readonly userId: string
  readonly departmentId: string | null
  readonly roleIds: readonly string[]
}

/**
 * 公告可见性共享 SQL 谓词：未软删 + 已发布 + 命中全体 / 部门 / 角色范围之一。
 * 所有条件内联进 `and()` / `or()`，避免 `if + conditions.push` 累积骨架。
 */
export function buildVisibleNoticeWhere(ctx: NoticeVisibilityContext): SQL {
  const where = and(
    isNull(notices.deletedAt),
    eq(notices.status, 'published'),
    or(
      eq(notices.targetScope, 'all'),
      ctx.departmentId !== null
        ? and(
            eq(notices.targetScope, 'departments'),
            sql`${notices.targetDepartmentIds} @> ARRAY[${ctx.departmentId}::uuid]::uuid[]`,
          )
        : undefined,
      ctx.roleIds.length > 0
        ? and(
            eq(notices.targetScope, 'roles'),
            sql`${notices.targetRoleIds} && ARRAY[${sql.join(
              ctx.roleIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )}]::uuid[]`,
          )
        : undefined,
    ),
  )
  return where ?? sql`false`
}
