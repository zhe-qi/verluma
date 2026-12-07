import type { ActionMetadata } from '#permissions'

export const permissions = {
  'import:read': { label: '查询异步导入任务与错误报告', group: '数据导入', mutating: false },
  'import:create': { label: '下载导入模板并发起异步批量导入', group: '数据导入', mutating: true },
} as const satisfies Record<string, ActionMetadata>
