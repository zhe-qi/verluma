import type { ActionMetadata } from '#permissions'

export const permissions = {
  'notice:read': { label: '查询系统公告与已读统计', group: '通知公告', mutating: false },
  'notice:write': {
    label: '创建、编辑、发布、撤回与删除系统公告',
    group: '通知公告',
    mutating: true,
  },
} as const satisfies Record<string, ActionMetadata>
