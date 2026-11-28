import { match } from 'ts-pattern'

import type { AuthenticatedUser } from '#shared/request-context'
import { createRowMapper, type WithInstant } from '#shared/row-types'
import {
  InboxNoticeItemSchema,
  UserNotificationSchema,
  type InboxNoticeItem,
  type NoticeStatus,
  type NoticeTargetScope,
  type UnreadSummaryOutput,
} from '@verluma/contract'

/** 判断公告可见性所需的当前用户上下文（部门 + 去重后的角色 ID） */
export interface NoticeVisibilityContext {
  readonly userId: string
  readonly departmentId: string | null
  readonly roleIds: readonly string[]
}

/** 判断公告可见性所需的公告字段（仅取状态与生效范围） */
export interface NoticeVisibilityFields {
  readonly status: NoticeStatus
  readonly targetScope: NoticeTargetScope
  readonly targetDepartmentIds: readonly string[]
  readonly targetRoleIds: readonly string[]
}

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
  actor: Pick<AuthenticatedUser, 'id' | 'departmentId' | 'roles'>,
): NoticeVisibilityContext {
  return {
    userId: actor.id,
    departmentId: actor.departmentId,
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

/**
 * 纯函数核心：判断当前用户能否看到某条公告。
 * 仅 `published` 且命中 `all` / `departments` / `roles` 生效范围之一时可见，
 * 草稿、已撤回与未命中范围的公告一律不可见（fail-closed）。
 */
export function canUserViewNotice(
  notice: NoticeVisibilityFields,
  ctx: NoticeVisibilityContext,
): boolean {
  if (notice.status !== 'published') {
    return false
  }
  return match(notice.targetScope)
    .with('all', () => true)
    .with(
      'departments',
      () => ctx.departmentId !== null && notice.targetDepartmentIds.includes(ctx.departmentId),
    )
    .with('roles', () => notice.targetRoleIds.some((roleId) => ctx.roleIds.includes(roleId)))
    .exhaustive()
}
