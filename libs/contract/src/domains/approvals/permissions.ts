import type { ActionMetadata } from '#permissions'

export const permissions = {
  'approval:design': { label: '设计与发布审批流程', group: '审批', mutating: true },
  'approval:read': { label: '查看审批与管理本人申请', group: '审批', mutating: false },
  'approval:start': { label: '发起审批', group: '审批', mutating: true },
  'approval:vote': { label: '审批待办投票', group: '审批', mutating: true },
  'approval:retry': { label: '重试审批结果执行', group: '审批', mutating: true },
} as const satisfies Record<string, ActionMetadata>
