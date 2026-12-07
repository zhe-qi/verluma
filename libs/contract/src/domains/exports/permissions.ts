import type { ActionMetadata } from '#permissions'

export const permissions = {
  'export:read': { label: '查询异步导出任务', group: '数据导出', mutating: false },
  'export:create': { label: '发起异步数据导出任务', group: '数据导出', mutating: true },
} as const satisfies Record<string, ActionMetadata>
