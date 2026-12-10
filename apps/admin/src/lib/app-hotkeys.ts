import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { defineAppHotkeys, type CustomHotkeys } from '@tanstack/react-hotkeys'
import { z } from 'zod'

const commandMenuOptions = {
  // 先于命令列表的 Ctrl+K 导航处理，弹窗拦截时仍保留浏览器默认行为。
  capture: true,
  ignoreInputs: false,
  preventDefault: false,
  stopPropagation: false,
} as const

export const appHotkeys = defineAppHotkeys({
  'command-menu.toggle': {
    hotkey: { default: 'Mod+K', alternates: [{ mac: 'Control+K', default: 'Meta+K' }] },
    options: commandMenuOptions,
  },
  'command-menu.open': {
    hotkey: { default: 'Mod+F', alternates: [{ mac: 'Control+F', default: 'Meta+F' }] },
    options: commandMenuOptions,
  },
  'settings.toggle': {
    hotkey: { default: 'Mod+,', alternates: [{ mac: 'Control+,', default: 'Meta+,' }] },
    options: commandMenuOptions,
  },
})

const storageKey = 'admin.shortcuts.v1'
const customHotkeysSchema = z.partialRecord(
  z.enum(['command-menu.toggle', 'command-menu.open', 'settings.toggle']),
  z.string().max(128).nullable(),
)

export function readCustomHotkeys(): CustomHotkeys {
  try {
    // TanStack Hotkeys 会进一步验证实际的按键组合。
    const result = customHotkeysSchema.safeParse(JSON.parse(getStoredValue(storageKey) ?? '{}'))
    return result.success ? (result.data as CustomHotkeys) : {}
  } catch {
    return {}
  }
}

export function saveCustomHotkeys(shortcuts: CustomHotkeys) {
  if (Object.keys(shortcuts).length === 0) {
    removeStoredValue(storageKey)
    return
  }
  setStoredValue(storageKey, JSON.stringify(shortcuts))
}

declare module '@tanstack/react-hotkeys' {
  interface Register {
    appHotkeys: typeof appHotkeys
  }
}
