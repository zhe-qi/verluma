import type { ActionMetadata } from '#permissions'

export const permissions = {
  'ops:read': {
    label: '查看运行态监控、Redis 缓存概况与 Webhook 回调记录',
    group: '系统运维',
    mutating: false,
  },
  'ops:write': {
    label: '执行缓存失效清理、Webhook 重放与兜底巡检',
    group: '系统运维',
    mutating: true,
  },
} as const satisfies Record<string, ActionMetadata>
