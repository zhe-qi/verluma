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
  readonly label: string
  readonly badgeVariant: NoticeBadgeVariant
}

interface NoticeFilterOption<TValue extends string> {
  readonly value: TValue
  readonly label: string
}

/** 公告类型中文标签与徽章变体（编译期完备，枚举新增字段会强制补齐）。 */
export const NOTICE_TYPE_META: Record<NoticeType, NoticeMetaEntry> = {
  announcement: { label: '系统公告', badgeVariant: 'default' },
  maintenance: { label: '系统维护', badgeVariant: 'secondary' },
  security: { label: '安全通告', badgeVariant: 'destructive' },
}

/** 公告状态中文标签与徽章变体（编译期完备）。 */
export const NOTICE_STATUS_META: Record<NoticeStatus, NoticeMetaEntry> = {
  draft: { label: '草稿', badgeVariant: 'outline' },
  published: { label: '已发布', badgeVariant: 'secondary' },
  revoked: { label: '已撤回', badgeVariant: 'destructive' },
}

/** 公告受众范围中文标签与徽章变体（编译期完备）。 */
export const NOTICE_TARGET_SCOPE_META: Record<NoticeTargetScope, NoticeMetaEntry> = {
  all: { label: '全员可见', badgeVariant: 'secondary' },
  departments: { label: '指定部门', badgeVariant: 'outline' },
  roles: { label: '指定角色', badgeVariant: 'outline' },
}

/** 公告类型筛选选项：由枚举真理源投影，供列表筛选与表单选择复用。 */
export const NOTICE_TYPE_OPTIONS: readonly NoticeFilterOption<NoticeType>[] = NOTICE_TYPES.map(
  (value) => ({
    value,
    label: NOTICE_TYPE_META[value].label,
  }),
)

/** 公告状态筛选选项：由枚举真理源投影。 */
export const NOTICE_STATUS_OPTIONS: readonly NoticeFilterOption<NoticeStatus>[] =
  NOTICE_STATUSES.map((value) => ({
    value,
    label: NOTICE_STATUS_META[value].label,
  }))

/** 公告受众范围选项：由枚举真理源投影。 */
export const NOTICE_TARGET_SCOPE_OPTIONS: readonly NoticeFilterOption<NoticeTargetScope>[] =
  NOTICE_TARGET_SCOPES.map((value) => ({
    value,
    label: NOTICE_TARGET_SCOPE_META[value].label,
  }))
