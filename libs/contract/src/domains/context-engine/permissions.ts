import type { ActionMetadata } from '#permissions'

export const permissions = {
  'context:read': { label: '检索文档与查看引用', group: '上下文引擎', mutating: false },
  'context:write': { label: '创建文档、提交与撤销修订', group: '上下文引擎', mutating: true },
  'context:share': { label: '调整集合与文档的阅读受众', group: '上下文引擎', mutating: true },
} as const satisfies Record<string, ActionMetadata>
