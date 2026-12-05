import { parseSettingsSection, type SettingsSectionId } from '@/features/settings/sections'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/settings/')({
  validateSearch: (search): { section?: SettingsSectionId } =>
    search.section === undefined ? {} : { section: parseSettingsSection(search.section) },
  beforeLoad: ({ search, preload }) => {
    if (preload) {
      return
    }
    useSettingsModalStore.getState().openSettings(search.section)
    throw redirect({ to: '/', replace: true })
  },
})
