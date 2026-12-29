import { z } from 'zod'

import type { DataScopeType } from '#enums'

import { domainPermissions } from './permissions.gen.ts'

export interface ActionMetadata {
  readonly label: string
  readonly group: string
  readonly mutating: boolean
}

/**
 * 全仓权限点唯一真理源（SSOT）。
 * - 零 Node / WASM 依赖，位于 `@verluma/contract` 底座，避免 `@verluma/contract` 与 `@verluma/authz` 循环依赖；
 * - 供 `@verluma/contract`（`adminProcedure` / `clientProcedure` 编译期强校验）、`@verluma/authz`（生成 `cedar.schema.json`）
 *   与 `apps/admin`（`<Can />`）三端共同消费。
 */
export const ACTIONS = domainPermissions

/** 全仓强类型权限动作联合（严禁在契约、`authorize()` 或 `<Can />` 中回退为裸 `string`） */
export type Permission = keyof typeof ACTIONS

export const ALL_PERMISSIONS = Object.keys(ACTIONS) as readonly Permission[]

/** 校验权限值，并为 Scalar 提供可复用的枚举定义与逐项说明。 */
export const PermissionSchema = z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]).meta({
  id: 'Permission',
  'x-enum-descriptions': Object.fromEntries(
    ALL_PERMISSIONS.map((permission) => [permission, ACTIONS[permission].label]),
  ),
})

export function isPermission(value: string): value is Permission {
  return Object.hasOwn(ACTIONS, value)
}

/** 只有按归属部门逐行校验的操作可通过任职授予。新增权限默认不在此列。 */
export const DEPARTMENT_PERMISSIONS: readonly Permission[] = [
  'user:read',
  'user:write',
  'department:read',
  'department:write',
  'resource:read',
  'resource:write',
  'audit:read',
  'import:read',
  'import:create',
  'export:read',
  'export:create',
].filter(isPermission)

interface RoleScopes {
  readonly dataScope: DataScopeType
  readonly scopeOverrides: readonly { readonly dataScope: DataScopeType }[]
}

export function requiresDepartment(role: RoleScopes) {
  return [role, ...role.scopeOverrides].some(
    ({ dataScope }) => dataScope === 'DEPT_ONLY' || dataScope === 'DEPT_AND_CHILDREN',
  )
}

export function isDepartmentRoleAllowed(
  role: RoleScopes & { readonly permissions: readonly Permission[]; readonly code?: string },
) {
  return (
    role.code !== 'super_admin' &&
    role.permissions.every((permission) => DEPARTMENT_PERMISSIONS.includes(permission)) &&
    [role, ...role.scopeOverrides].every(
      ({ dataScope }) => dataScope !== 'ALL' && dataScope !== 'CUSTOM',
    )
  )
}
