import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { memoryOwners, memorySources } from './context-engine-memory.ts'

const { createdAt } = baseColumnComments
export const memoryComments = [
  describeTable(memoryOwners, {
    table: '个人展示偏好的所有权和使用开关',
    columns: {
      userId: '偏好所属账号',
      bank: '远端个人记忆库随机标识',
      version: '本人操作的并发版本',
      enabled: '是否允许保存和召回，暂停不清除历史',
      createdAt,
    },
  }),
  describeTable(memorySources, {
    table: '本人确认的展示偏好版本和远端同步、撤销清理凭据',
    columns: {
      document: '本版独立的远端幂等文档键',
      userId: '所属账号',
      version: '保存时的主体版本',
      preference: '限定展示偏好代码，撤销即置空',
      createdAt,
      syncedAt: '远端确认写入时间',
      revokedAt: '本地失效时间',
      cleanedAt: '远端确认清除时间',
      claim: '当前同步操作的认领标识',
      nextAttempt: '可领取时间，也用于写入租期和定期授权复查',
    },
  }),
]
