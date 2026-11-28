import { NoticeSchema, UserNotificationSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { noticeReads, notices, userNotifications } from './notices.ts'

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

  describeTable(userNotifications, {
    table: '个人站内信表（写扩散模型，承载导出/导入/安全等个人触达消息）',
    columns: {
      ...extractSchemaComments(UserNotificationSchema),
    },
  }),
] as const
