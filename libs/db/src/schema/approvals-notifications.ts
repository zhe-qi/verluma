import { index, pgTable, primaryKey, uuid } from 'drizzle-orm/pg-core'

import { pgInstantNow } from '../columns.ts'
import { approvalEvents, approvalInstances } from './approvals.ts'
import { users } from './auth.ts'
import { userNotifications } from './notifications.ts'

export const approvalNotifications = pgTable(
  'approval_notifications',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => approvalEvents.id, { onDelete: 'cascade' }),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id')
      .notNull()
      .unique()
      .references(() => userNotifications.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.recipientId] }),
    index('approval_notifications_recipient_idx').on(table.recipientId),
  ],
)

export const approvalBusinessExecutions = pgTable('approval_business_executions', {
  instanceId: uuid('instance_id')
    .primaryKey()
    .references(() => approvalInstances.id, { onDelete: 'restrict' }),
  createdAt: pgInstantNow('created_at'),
})
