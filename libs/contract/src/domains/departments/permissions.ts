import type { ActionMetadata } from '#permissions'

export const permissions = {
  'department:read': { label: '查询组织部门树', group: '组织架构', mutating: false },
  'department:write': { label: '维护组织部门树', group: '组织架构', mutating: true },
} as const satisfies Record<string, ActionMetadata>
