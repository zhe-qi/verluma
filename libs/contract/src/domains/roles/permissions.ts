import type { ActionMetadata } from '#permissions'

export const permissions = {
  'role:read': { label: '查询角色与权限配置', group: '角色权限', mutating: false },
  'role:write': { label: '新增、编辑与删除角色', group: '角色权限', mutating: true },
} as const satisfies Record<string, ActionMetadata>
