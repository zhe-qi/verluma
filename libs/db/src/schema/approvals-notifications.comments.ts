import { describeTable } from '@verluma/db-comments'

import { approvalBusinessExecutions, approvalNotifications } from './approvals-notifications.ts'

export const approvalNotificationsComments = [
  describeTable(approvalNotifications, {
    table: '审批事件和个人站内信的关联，每个事件对同一用户只投递一次',
    columns: {
      eventId: '审批事件 ID',
      recipientId: '接收人用户 ID',
      notificationId: '站内信 ID，继承站内信已读和留存规则',
    },
  }),
  describeTable(approvalBusinessExecutions, {
    table: '审批业务执行凭证，与适配器的业务写入同事务提交',
    columns: {
      instanceId: '已执行业务写入的审批实例 ID',
      createdAt: '业务执行时间',
    },
  }),
] as const
