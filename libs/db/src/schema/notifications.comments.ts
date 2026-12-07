import { UserNotificationSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { userNotifications } from './notifications.ts'

export const notificationsComments = [
  describeTable(userNotifications, {
    table: '个人站内信表（写扩散模型，承载导出/导入/安全等个人触达消息）',
    columns: {
      ...extractSchemaComments(UserNotificationSchema),
    },
  }),
] as const
