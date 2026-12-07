import type { ActionMetadata } from '#permissions'

export const permissions = {
  'audit:read': { label: '查询审计日志与前后快照', group: '安全治理', mutating: false },
} as const satisfies Record<string, ActionMetadata>
