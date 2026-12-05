import { defineAppHotkeys } from '@tanstack/react-hotkeys'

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
})

declare module '@tanstack/react-hotkeys' {
  interface Register {
    appHotkeys: typeof appHotkeys
  }
}
