import { DEFAULT_SETTINGS_SECTION, type SettingsSectionId } from '@/features/settings/sections'
import { create } from 'zustand'

interface SettingsModalState {
  readonly open: boolean
  readonly section: SettingsSectionId
  readonly history: readonly SettingsSectionId[]
  readonly historyIndex: number
  readonly openSettings: (section?: SettingsSectionId) => void
  readonly closeSettings: () => void
  readonly setOpen: (open: boolean) => void
  readonly selectSection: (section: SettingsSectionId) => void
  readonly goBack: () => void
  readonly goForward: () => void
  readonly reset: () => void
}

const INITIAL_STATE: Pick<SettingsModalState, 'open' | 'section' | 'history' | 'historyIndex'> = {
  open: false,
  section: DEFAULT_SETTINGS_SECTION,
  history: [DEFAULT_SETTINGS_SECTION],
  historyIndex: 0,
}

export const useSettingsModalStore = create<SettingsModalState>()((set) => ({
  ...INITIAL_STATE,
  openSettings: (targetSection) =>
    set((state) => {
      const nextSection = targetSection ?? state.section
      if (!state.open) {
        return {
          open: true,
          section: nextSection,
          history: [nextSection],
          historyIndex: 0,
        }
      }
      if (targetSection && targetSection !== state.section) {
        const nextHistory = [...state.history.slice(0, state.historyIndex + 1), targetSection]
        return {
          open: true,
          section: targetSection,
          history: nextHistory,
          historyIndex: nextHistory.length - 1,
        }
      }
      return { open: true }
    }),
  closeSettings: () => set({ open: false }),
  setOpen: (open) =>
    set((state) => {
      if (open === state.open) {
        return state
      }
      if (!open) {
        return { open: false }
      }
      return {
        open: true,
        history: [state.section],
        historyIndex: 0,
      }
    }),
  selectSection: (nextSection) =>
    set((state) => {
      if (nextSection === state.section) {
        return state
      }
      const nextHistory = [...state.history.slice(0, state.historyIndex + 1), nextSection]
      return {
        section: nextSection,
        history: nextHistory,
        historyIndex: nextHistory.length - 1,
      }
    }),
  goBack: () =>
    set((state) => {
      if (state.historyIndex <= 0) {
        return state
      }
      const nextIndex = state.historyIndex - 1
      const nextSection = state.history.at(nextIndex)
      if (nextSection === undefined) {
        return state
      }
      return {
        section: nextSection,
        historyIndex: nextIndex,
      }
    }),
  goForward: () =>
    set((state) => {
      if (state.historyIndex >= state.history.length - 1) {
        return state
      }
      const nextIndex = state.historyIndex + 1
      const nextSection = state.history.at(nextIndex)
      if (nextSection === undefined) {
        return state
      }
      return {
        section: nextSection,
        historyIndex: nextIndex,
      }
    }),
  reset: () => set(INITIAL_STATE),
}))
