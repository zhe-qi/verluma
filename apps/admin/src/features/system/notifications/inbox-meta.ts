import { type NoticeType, type NotificationCategory } from '@verluma/contract'

/** 消息中心徽章可用的语义化样式变体，直接透传给 `Badge` 的 `variant`。 */
type InboxBadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

interface InboxMetaEntry {
  readonly label: string
  readonly badgeVariant: InboxBadgeVariant
}

/** 个人站内信分类的简体中文标签与徽章样式（编译期穷尽全部分类）。 */
export const NOTIFICATION_CATEGORY_META: Record<NotificationCategory, InboxMetaEntry> = {
  system: { label: '系统消息', badgeVariant: 'default' },
  export: { label: '数据导出', badgeVariant: 'secondary' },
  import: { label: '数据导入', badgeVariant: 'outline' },
  security: { label: '安全提醒', badgeVariant: 'destructive' },
}

/** 系统公告类型的简体中文标签与徽章样式（编译期穷尽全部类型）。 */
export const NOTICE_TYPE_META: Record<NoticeType, InboxMetaEntry> = {
  announcement: { label: '系统公告', badgeVariant: 'default' },
  maintenance: { label: '系统维护', badgeVariant: 'secondary' },
  security: { label: '安全通告', badgeVariant: 'destructive' },
}
