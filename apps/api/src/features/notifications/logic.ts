import type { NoticeVisibilityContext } from '#shared/notice-visibility'
import type { AuthenticatedUser } from '#shared/request-context'
import { createRowMapper, type WithInstant } from '#shared/row-types'
import {
  InboxNoticeItemSchema,
  UserNotificationSchema,
  type InboxNoticeItem,
  type UnreadSummaryOutput,
} from '@verluma/contract'

/** 收件箱公告行：映射前仅缺 `isRead`，时间列仍为 `Temporal.Instant` */
type InboxNoticeRow = WithInstant<Omit<InboxNoticeItem, 'isRead'>, 'publishedAt' | 'readAt'>

/** 个人站内信行 → 契约 DTO（`readAt` / `createdAt` 转 ISO 8601 字符串） */
export const toUserNotification = createRowMapper(UserNotificationSchema, ['readAt', 'createdAt'])

const mapInboxNoticeBase = createRowMapper(InboxNoticeItemSchema.omit({ isRead: true }), [
  'publishedAt',
  'readAt',
])

/** 收件箱公告行 → 契约 DTO，`isRead` 由 `readAt` 是否为空派生 */
export function toInboxNoticeItem(row: InboxNoticeRow): InboxNoticeItem {
  return {
    ...mapInboxNoticeBase(row),
    isRead: row.readAt !== null,
  }
}

/** 从已认证主体提取公告可见性上下文，角色 ID 去重后保持首次出现顺序 */
export function extractNoticeVisibilityContext(
  actor: Pick<AuthenticatedUser, 'id' | 'departmentIds' | 'roles'>,
): NoticeVisibilityContext {
  return {
    userId: actor.id,
    departmentIds: actor.departmentIds ?? [],
    roleIds: [...new Set(actor.roles.map((role) => role.id))],
  }
}

/** 防御性归一化未读计数：截断小数并钳制为非负整数 */
function normalizeUnreadCount(value: number): number {
  return Math.max(0, Math.trunc(value))
}

/** 汇总个人站内信与系统公告的未读计数，并给出相加后的未读总数 */
export function buildUnreadSummary(
  personalUnreadCount: number,
  noticeUnreadCount: number,
): UnreadSummaryOutput {
  const personal = normalizeUnreadCount(personalUnreadCount)
  const notice = normalizeUnreadCount(noticeUnreadCount)
  return {
    personalUnreadCount: personal,
    noticeUnreadCount: notice,
    totalUnreadCount: personal + notice,
  }
}
