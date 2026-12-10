import { m } from '@/paraglide/messages.js'
import {
  Accessibility,
  Bell,
  Keyboard,
  LayoutTemplate,
  LockKeyhole,
  Palette,
  ShieldCheck,
  Table2,
  UserRound,
} from 'lucide-react'

export const DEFAULT_SETTINGS_SECTION = 'appearance'

export const SETTINGS_GROUPS = {
  preferences: m.settings_preferences_group(),
  account: m.settings_account_group(),
} as const

export const SETTINGS_SECTIONS = {
  appearance: {
    group: 'preferences',
    icon: Palette,
    title: m.settings_appearance(),
    description: m.settings_appearance_description(),
  },
  accessibility: {
    group: 'preferences',
    icon: Accessibility,
    title: m.settings_accessibility(),
    description: m.settings_accessibility_description(),
  },
  layout: {
    group: 'preferences',
    icon: LayoutTemplate,
    title: m.settings_layout(),
    description: m.settings_layout_description(),
  },
  tables: {
    group: 'preferences',
    icon: Table2,
    title: m.settings_tables(),
    description: m.settings_tables_description(),
  },
  shortcuts: {
    group: 'preferences',
    icon: Keyboard,
    title: m.settings_shortcuts(),
    description: m.settings_shortcuts_description(),
  },
  notifications: {
    group: 'preferences',
    icon: Bell,
    title: m.settings_notifications(),
    description: m.settings_notifications_description(),
  },
  profile: {
    group: 'account',
    icon: UserRound,
    title: m.settings_profile(),
    description: m.settings_profile_description(),
  },
  security: {
    group: 'account',
    icon: LockKeyhole,
    title: m.settings_security(),
    description: m.settings_security_description(),
  },
  access: {
    group: 'account',
    icon: ShieldCheck,
    title: m.settings_access(),
    description: m.settings_access_description(),
  },
} as const

export type SettingsSectionId = keyof typeof SETTINGS_SECTIONS

export const SETTINGS_SECTION_IDS = Object.keys(SETTINGS_SECTIONS) as SettingsSectionId[]

export function parseSettingsSection(value: unknown): SettingsSectionId {
  return typeof value === 'string' && Object.hasOwn(SETTINGS_SECTIONS, value)
    ? (value as SettingsSectionId)
    : DEFAULT_SETTINGS_SECTION
}
