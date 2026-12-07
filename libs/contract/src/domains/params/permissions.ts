import type { ActionMetadata } from '#permissions'

export const permissions = {
  'param:read': { label: '查询系统参数', group: '系统参数', mutating: false },
  'param:write': { label: '新增、编辑与删除系统参数', group: '系统参数', mutating: true },
} as const satisfies Record<string, ActionMetadata>
