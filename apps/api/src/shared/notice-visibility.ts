import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm'

import { notices, users } from '@verluma/db/schema'

/** 已停用或软删除的账号不属于公告受众。 */
export const activeNoticeRecipientWhere = sql`(${users.status} = 'active' and ${users.deletedAt} is null)`

export interface NoticeVisibilityContext {
  readonly userId: string
  readonly departmentIds: readonly string[]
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
    sql`exists (
      select 1 from ${users}
      where ${users.id} = ${ctx.userId} and ${activeNoticeRecipientWhere}
    )`,
    or(
      eq(notices.targetScope, 'all'),
      ctx.departmentIds.length > 0
        ? and(
            eq(notices.targetScope, 'departments'),
            sql`${notices.targetDepartmentIds} && ${sql.param(ctx.departmentIds)}::uuid[]`,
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
