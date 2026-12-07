import type { ActionMetadata } from '#permissions'

export const permissions = {
  'ai:use': { label: '使用 AI 快捷助手查询与问答', group: 'AI 助手', mutating: false },
  'ai:mutate': { label: '允许通过 AI 助手发起受控数据变更', group: 'AI 助手', mutating: true },
  'ai:audit:read': {
    label: '查看全员或部门范围内的 AI 交互审计记录',
    group: '安全治理',
    mutating: false,
  },
} as const satisfies Record<string, ActionMetadata>
