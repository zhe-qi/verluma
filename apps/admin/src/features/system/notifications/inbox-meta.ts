import { m } from '@/paraglide/messages.js'

import { type NoticeType, type NotificationCategory } from '@verluma/contract'

/** 消息中心徽章可用的语义化样式变体，直接透传给 `Badge` 的 `variant`。 */
type InboxBadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

interface InboxMetaEntry {
  readonly label: () => string
  readonly badgeVariant: InboxBadgeVariant
}

/** 个人站内信分类的标签与徽章样式（编译期穷尽全部分类）。 */
export const NOTIFICATION_CATEGORY_META: Record<NotificationCategory, InboxMetaEntry> = {
  system: { label: m.inbox_category_system, badgeVariant: 'default' },
  export: { label: m.inbox_category_export, badgeVariant: 'secondary' },
  import: { label: m.inbox_category_import, badgeVariant: 'outline' },
  security: { label: m.inbox_category_security, badgeVariant: 'destructive' },
}

/** 系统公告类型的标签与徽章样式（编译期穷尽全部类型）。 */
export const NOTICE_TYPE_META: Record<NoticeType, InboxMetaEntry> = {
  announcement: { label: m.inbox_type_announcement, badgeVariant: 'default' },
  maintenance: { label: m.inbox_type_maintenance, badgeVariant: 'secondary' },
  security: { label: m.inbox_type_security, badgeVariant: 'destructive' },
}
