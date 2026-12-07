import { NoticeSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { noticeReads, notices } from './notices.ts'

export const noticesComments = [
  describeTable(notices, {
    table: '系统公告表（读扩散模型，支持全员/部门/角色定向展示）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(NoticeSchema, { omit: ['publisherName', 'readCount'] }),
    },
  }),

  describeTable(noticeReads, {
    table: '系统公告已读回执表（复合主键保证幂等去重）',
    columns: {
      noticeId: '公告 ID',
      userId: '已读用户 ID',
      readAt: '首次阅读时间（UTC）',
    },
  }),
] as const
