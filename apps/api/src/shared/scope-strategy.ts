import { sql, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'

import { users } from '@verluma/db/schema'

import { scopeStrategy } from '../composition/scope-strategy.gen.ts'
import { appError } from './errors.ts'

export function projectMembership(userId: SQL) {
  return (
    scopeStrategy?.membership(userId) ?? {
      userDepartmentId: sql<string | null>`null::uuid`,
      userDepartment: sql<{ id: string; name: string; code: string } | null>`null::jsonb`,
    }
  )
}
export const { userDepartmentId, userDepartment } = projectMembership(sql`${users}.id`)

export function departmentMembers(departmentIds: SQL) {
  return scopeStrategy?.departmentMembers(departmentIds) ?? sql`select null::uuid where false`
}

export function usersInDepartments(ids: readonly string[]) {
  const departmentIds = sql`${sql.param(ids)}::uuid[]`
  return sql`${users.id} in (${departmentMembers(departmentIds)})`
}

export function userDepartmentFilter(include?: string, exclude?: string) {
  if (!include && !exclude) {
    return undefined
  }
  return scopeStrategy?.filterUsers(include, exclude) ?? sql`false`
}

export const lockReferencedDepartments = (ids: readonly string[], activeOnly = false) =>
  scopeStrategy?.lockDepartments(ids, activeOnly) ?? Effect.succeed([])
export const loadRoleDepartmentIds = (ids: readonly string[]) =>
  scopeStrategy?.loadRoleDepartments(ids) ?? Effect.succeed(new Map<string, string[]>())
export const setRoleDepartments = (id: string, ids: readonly string[]) =>
  scopeStrategy?.setRoleDepartments(id, ids) ??
  (ids.length ? appError('VALIDATION_ERROR', undefined, { why: '未安装部门模块' }) : Effect.void)
export const setUserDepartment = (id: string, departmentId: string | null) =>
  scopeStrategy?.setUserDepartment(id, departmentId) ??
  (departmentId ? appError('VALIDATION_ERROR', undefined, { why: '未安装部门模块' }) : Effect.void)
export const clearDepartmentsLeadersRepo = (ids: readonly string[]) =>
  scopeStrategy?.removeUsers(ids) ?? Effect.void
