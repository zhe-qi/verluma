import type { ActionMetadata } from '#permissions'

export const permissions = {
  'session:read': { label: '查看在线登录会话', group: '安全治理', mutating: false },
  'session:revoke': { label: '强制踢出在线会话', group: '安全治理', mutating: true },
} as const satisfies Record<string, ActionMetadata>
