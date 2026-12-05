import { useSettingsModalStore } from '@/stores/settings-modal-store'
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
 * - 监听 `⌘,` / `Ctrl+,` 快捷键随处打开或关闭设置弹窗；
 * - 首次打开后再按需挂载 `SettingsModal`，关闭后保留 chunk 实例避免反复抖动。
 */
export function SettingsModalHost() {
  const open = useSettingsModalStore((state) => state.open)
  const setOpen = useSettingsModalStore((state) => state.setOpen)
  const [hasMounted, setHasMounted] = useState(open)

  useEffect(() => {
    if (open) {
      setHasMounted(true)
    }
  }, [open])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.isComposing ||
        event.key !== ',' ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey
      ) {
        return
      }
      const isOpen = useSettingsModalStore.getState().open
      if (!isOpen) {
        // 其他弹窗（如命令面板、业务表单弹窗）打开时不叠层呼出设置
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) {
          return
        }
        event.preventDefault()
        setOpen(true)
        return
      }
      // 设置弹窗内存在嵌套子弹窗（改密、2FA、重置确认等）时不跳过子弹窗直接关闭底层设置
      const openDialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]')
      if (openDialogs.length > 1) {
        return
      }
      event.preventDefault()
      setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [setOpen])

  if (!hasMounted) {
    return null
  }

  return (
    <Suspense fallback={null}>
      <LazySettingsModal />
    </Suspense>
  )
}
