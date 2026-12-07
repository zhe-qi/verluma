import type { ActionMetadata } from '#permissions'

export const permissions = {
  'resource:read': { label: '查询与预签名下载文件资源', group: '文件资源', mutating: false },
  'resource:write': { label: '预签名上传、确认与删除文件资源', group: '文件资源', mutating: true },
} as const satisfies Record<string, ActionMetadata>
