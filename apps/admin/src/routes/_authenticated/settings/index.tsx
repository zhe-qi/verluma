import { Settings } from '@/features/settings'
import { parseSettingsSection, type SettingsSectionId } from '@/features/settings/sections'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/settings/')({
  validateSearch: (search): { section?: SettingsSectionId } =>
    search.section === undefined ? {} : { section: parseSettingsSection(search.section) },
  component: Settings,
})
