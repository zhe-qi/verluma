import { describeTable } from '@verluma/db-comments'

import { stateSessions } from './legacy-sessions.ts'

export const legacySessionComments = [
  describeTable(stateSessions, {
    table: '旧版共享状态会话与设备绑定，仅供升级回退',
    columns: {
      id: '会话编号',
      userId: '认证用户编号',
      token: '登录令牌',
      payload: '认证会话与用户快照',
      publicKey: '绑定设备公钥',
      refreshSlot: '最近使用的设备刷新时间片',
      expiresAt: '会话与绑定的共同截止时间',
    },
  }),
]
