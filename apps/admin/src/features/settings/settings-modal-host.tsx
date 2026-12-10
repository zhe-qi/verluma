import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useAppHotkeys, useHotkey } from '@tanstack/react-hotkeys'
import { lazy, Suspense, useEffect, useState } from 'react'

const loadSettingsModal = () =>
  import('@/features/settings').then((mod) => ({ default: mod.SettingsModal }))

const LazySettingsModal = lazy(loadSettingsModal)

let preloaded = false

/**
 * 静默预加载设置弹窗 chunk（悬停/聚焦设置入口时调用，避免首屏携带设置页代码）。
 */
export function preloadSettingsModal(): void {
  if (preloaded) {
    return
  }
  preloaded = true
  void loadSettingsModal().catch(() => {
    preloaded = false
  })
}

/**
 * 全局设置弹窗宿主：
 * - 注册打开与关闭设置弹窗的全局快捷键；
 * - 首次打开后再按需挂载 `SettingsModal`，关闭后保留 chunk 实例避免反复抖动。
 */
export function SettingsModalHost() {
  const open = useSettingsModalStore((state) => state.open)
  const setOpen = useSettingsModalStore((state) => state.setOpen)
  const [hasMounted, setHasMounted] = useState(open)
  const hotkeys = useAppHotkeys()

  useEffect(() => {
    if (open) {
      setHasMounted(true)
    }
  }, [open])

  useHotkey(hotkeys['settings.toggle'], (event) => {
    if (event.defaultPrevented || event.repeat || event.isComposing) {
      return
    }
    const isOpen = useSettingsModalStore.getState().open
    // 有其他弹窗时，不跨过它操作底层的设置窗口。
    const openDialogs = document.querySelectorAll(
      '[role="dialog"][data-open], [role="alertdialog"][data-open]',
    )
    if (openDialogs.length > Number(isOpen) || document.querySelector('[data-recording-hotkey]')) {
      return
    }
    event.preventDefault()
    setOpen(!isOpen)
  })

  if (!hasMounted) {
    return null
  }

  return (
    <Suspense fallback={null}>
      <LazySettingsModal />
    </Suspense>
  )
}
