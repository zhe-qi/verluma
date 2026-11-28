import { LayoutTemplate, LockKeyhole, Palette, ShieldCheck, Table2, UserRound } from 'lucide-react'

export const DEFAULT_SETTINGS_SECTION = 'appearance'

export const SETTINGS_GROUPS = {
  preferences: '控制台偏好',
  account: '我的账号',
} as const

export const SETTINGS_SECTIONS = {
  appearance: {
    group: 'preferences',
    icon: Palette,
    title: '界面外观',
    description: '调整控制台的色彩模式和主题色。',
  },
  layout: {
    group: 'preferences',
    icon: LayoutTemplate,
    title: '布局与密度',
    description: '调整侧边栏的显示方式和内容区留白。',
  },
  tables: {
    group: 'preferences',
    icon: Table2,
    title: '数据表格',
    description: '调整列表页的表格显示行为。',
  },
  profile: {
    group: 'account',
    icon: UserRound,
    title: '个人资料',
    description: '管理头像和显示名称，查看登录账号。',
  },
  security: {
    group: 'account',
    icon: LockKeyhole,
    title: '账号安全',
    description: '管理登录密码与两步验证。',
  },
  access: {
    group: 'account',
    icon: ShieldCheck,
    title: '角色与权限',
    description: '查看当前会话的所属部门、角色与访问权限。',
  },
} as const

export type SettingsSectionId = keyof typeof SETTINGS_SECTIONS

export const SETTINGS_SECTION_IDS = Object.keys(SETTINGS_SECTIONS) as SettingsSectionId[]

export function parseSettingsSection(value: unknown): SettingsSectionId {
  return typeof value === 'string' && Object.hasOwn(SETTINGS_SECTIONS, value)
    ? (value as SettingsSectionId)
    : DEFAULT_SETTINGS_SECTION
}
