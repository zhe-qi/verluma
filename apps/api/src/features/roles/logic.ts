import { createRowMapper, type WithInstant } from '#shared/row-types'
import { isPermission } from '@verluma/authz/actions'
import {
  ROLE_SYSTEM_LOCKED_FIELDS,
  type UpdateRoleInput,
  RoleMemberSchema,
  RoleSchema,
  type DataScopeType,
  type Role,
} from '@verluma/contract'

export function evaluateSystemRoleUpdate(
  isSystem: boolean,
  input: UpdateRoleInput,
):
  | { readonly kind: 'allow' }
  | { readonly kind: 'immutable_authz_fields'; readonly fields: readonly string[] } {
  const fields = isSystem
    ? ROLE_SYSTEM_LOCKED_FIELDS.filter((field) => input[field] !== undefined)
    : []
  return fields.length > 0 ? { kind: 'immutable_authz_fields', fields } : { kind: 'allow' }
}

/** 角色本体行（不含 `role_departments` 关联列，关联 ID 由壳层单独装载） */
type RoleRow = WithInstant<Omit<Role, 'customDepartmentIds'>, 'createdAt' | 'updatedAt'>

/** 角色行 + 自定义数据范围部门 ID 列表（`role_departments` 聚合结果） */
export interface RoleWithDepartments {
  readonly role: RoleRow
  readonly customDepartmentIds: readonly string[]
}

const mapRoleBase = createRowMapper(RoleSchema.omit({ customDepartmentIds: true }), [
  'createdAt',
  'updatedAt',
])

/** 纯函数核心：角色行 + 自定义部门 ID → 契约 DTO（时间统一转 ISO 8601 字符串） */
export function toRole(entry: RoleWithDepartments): Role {
  return {
    ...mapRoleBase(entry.role),
    customDepartmentIds: [...entry.customDepartmentIds],
  }
}

/**
 * 纯函数核心：筛出未在 `ACTIONS` 中登记的权限点，空数组表示全部合法。
 * 只负责「判定」，错误码映射留给壳层，保持核心可穷举单测。
 */
export function findUnknownPermissions(permissions: readonly string[]): readonly string[] {
  return permissions.filter((item) => !isPermission(item))
}

/** 纯函数核心：角色成员联表行 → 契约成员 DTO（分配时间转 ISO 8601 字符串） */
export const toRoleMember = createRowMapper(RoleMemberSchema, ['assignedAt'])

/** 自定义数据范围部门 ID 归一化决策：`ok` 携带去重结果，`empty` 表示 CUSTOM 但未选部门 */
export type CustomDepartmentScopeDecision =
  | { readonly kind: 'ok'; readonly departmentIds: readonly string[] }
  | { readonly kind: 'empty' }

/**
 * 纯函数核心：按有效数据范围归一化 `customDepartmentIds`。
 * - 非 `CUSTOM` 时忽略入参并返回空列表（避免脏关联残留）；
 * - `CUSTOM` 时去重，去重后为空则返回 `empty` 决策交壳层映射为业务错误。
 */
export function normalizeCustomDepartmentIds(
  dataScope: DataScopeType,
  raw: readonly string[] | undefined,
): CustomDepartmentScopeDecision {
  if (dataScope !== 'CUSTOM') {
    return { kind: 'ok', departmentIds: [] }
  }
  const departmentIds = [...new Set(raw ?? [])]
  if (departmentIds.length === 0) {
    return { kind: 'empty' }
  }
  return { kind: 'ok', departmentIds }
}
