import type { ActionMetadata } from '#permissions'

export const permissions = {
  'user:read': { label: '查询用户列表与详情', group: '用户管理', mutating: false },
  'user:write': { label: '新增、编辑、启停用户与分配角色', group: '用户管理', mutating: true },
} as const satisfies Record<string, ActionMetadata>
