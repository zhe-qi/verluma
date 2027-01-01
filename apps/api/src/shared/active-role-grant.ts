import { sql } from 'drizzle-orm'

import { DEPARTMENT_PERMISSIONS } from '@verluma/contract/permissions'
import { roles, userRoles } from '@verluma/db/schema'

import { departmentMembers } from './data-scope/strategy.ts'

/** 主体、角色受众和强制两步验证共用同一生效条件。调用方负责校验账号状态。 */
export function activeRoleGrantSql(binding = sql`${userRoles}`, role = sql`${roles}`) {
  const department = sql`${binding}.department_id`
  return sql`(
    ${role}.status = 'active' and ${role}.deleted_at is null
    and (
      (${department} is null
        and ${binding}.source = 'manual'
        and ${role}.data_scope not in ('DEPT_ONLY', 'DEPT_AND_CHILDREN')
        and not (${role}.scope_overrides @> '[{"dataScope":"DEPT_ONLY"}]'::jsonb
              or ${role}.scope_overrides @> '[{"dataScope":"DEPT_AND_CHILDREN"}]'::jsonb))
      or
      (${department} is not null
        and (${binding}.source = 'manual' or ${binding}.expires_at > statement_timestamp())
        and ${role}.code <> 'super_admin'
        and ${role}.permissions <@ ${sql.param(DEPARTMENT_PERMISSIONS)}::text[]
        and ${role}.data_scope not in ('ALL', 'CUSTOM')
        and not (${role}.scope_overrides @> '[{"dataScope":"ALL"}]'::jsonb
              or ${role}.scope_overrides @> '[{"dataScope":"CUSTOM"}]'::jsonb)
        and ${binding}.user_id in (${departmentMembers(sql`array[${department}]::uuid[]`)}))
    )
  )`
}
