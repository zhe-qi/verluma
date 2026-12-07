import type { ActionMetadata } from '#permissions'

export const permissions = {
  'dict:read': { label: '查询字典与字典项', group: '字典管理', mutating: false },
  'dict:write': { label: '新增、编辑与删除字典', group: '字典管理', mutating: true },
} as const satisfies Record<string, ActionMetadata>
