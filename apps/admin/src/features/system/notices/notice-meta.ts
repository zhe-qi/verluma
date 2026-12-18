import type { StatusTone } from '@/components/status-badge'
import { m } from '@/paraglide/messages.js'

import {
  NOTICE_STATUSES,
  NOTICE_TARGET_SCOPES,
  NOTICE_TYPES,
  type NoticeStatus,
  type NoticeTargetScope,
  type NoticeType,
} from '@verluma/contract'

/** 徽章配色变体：限定为 `Badge` 组件已支持的语义变体，禁止硬编码颜色。 */
type NoticeBadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

interface NoticeMetaEntry {
  readonly label: () => string
  readonly badgeVariant: NoticeBadgeVariant
}

interface NoticeFilterOption<TValue extends string> {
  readonly value: TValue
  readonly label: string
}

/** 公告类型标签与徽章变体（编译期完备，枚举新增字段会强制补齐）。 */
export const NOTICE_TYPE_META: Record<NoticeType, NoticeMetaEntry> = {
  announcement: { label: m.notices_type_announcement, badgeVariant: 'default' },
  maintenance: { label: m.notices_type_maintenance, badgeVariant: 'secondary' },
  security: { label: m.notices_type_security, badgeVariant: 'destructive' },
}

/** 公告状态标签与徽章变体（编译期完备）。 */
export const NOTICE_STATUS_META: Record<NoticeStatus, { label: () => string; tone: StatusTone }> = {
  draft: { label: m.notices_status_draft, tone: 'neutral' },
  published: { label: m.notices_status_published, tone: 'success' },
  revoked: { label: m.notices_status_revoked, tone: 'danger' },
}

/** 公告受众范围标签与徽章变体（编译期完备）。 */
export const NOTICE_TARGET_SCOPE_META: Record<NoticeTargetScope, NoticeMetaEntry> = {
  all: { label: m.notices_scope_all, badgeVariant: 'secondary' },
  departments: { label: m.notices_scope_departments, badgeVariant: 'outline' },
  roles: { label: m.notices_scope_roles, badgeVariant: 'outline' },
}

/** 公告类型筛选选项：由枚举真理源投影，供列表筛选与表单选择复用。 */
export function getNoticeTypeOptions(): readonly NoticeFilterOption<NoticeType>[] {
  return NOTICE_TYPES.map((value) => ({
    value,
    label: NOTICE_TYPE_META[value].label(),
  }))
}

/** 公告状态筛选选项：由枚举真理源投影。 */
export function getNoticeStatusOptions(): readonly NoticeFilterOption<NoticeStatus>[] {
  return NOTICE_STATUSES.map((value) => ({
    value,
    label: NOTICE_STATUS_META[value].label(),
  }))
}

/** 公告受众范围选项：由枚举真理源投影。 */
export function getNoticeTargetScopeOptions(): readonly NoticeFilterOption<NoticeTargetScope>[] {
  return NOTICE_TARGET_SCOPES.map((value) => ({
    value,
    label: NOTICE_TARGET_SCOPE_META[value].label(),
  }))
}
