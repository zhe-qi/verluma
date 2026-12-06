import { Button } from '@/components/ui/button'
import { useLayout } from '@/context/layout-provider'
import { preloadSettingsModal } from '@/features/settings/settings-modal-host'
import { m } from '@/paraglide/messages.js'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { Minimize2, Settings } from 'lucide-react'
import { useEffect, useEffectEvent } from 'react'

/**
 * 内容全屏模式下的退出入口：右上角低调悬浮按钮，并支持 Alt+Shift+F 快捷键还原布局。
 */
export function FullContentExit() {
  const { layoutMode, exitFullContent } = useLayout()

  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      layoutMode === 'full-content' &&
      event.altKey &&
      event.shiftKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault()
      exitFullContent()
    }
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleShortcut(event)
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  if (layoutMode !== 'full-content') {
    return null
  }

  return (
    <div
      data-slot="full-content-exit"
      className="fixed end-[calc(0.75rem+var(--ai-drawer-width,0px))] top-3 z-50 flex items-center gap-1.5 opacity-55 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        title={m.nav_exit_full_content_hint()}
        aria-label={m.nav_exit_full_content()}
        onClick={exitFullContent}
        className="bg-background/90 shadow-md backdrop-blur-sm"
      >
        <Minimize2 className="size-3.5" />
        <span>{m.nav_exit_full_content()}</span>
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        title={m.nav_preferences()}
        aria-label={m.nav_preferences()}
        onPointerEnter={preloadSettingsModal}
        onFocus={preloadSettingsModal}
        onClick={() => useSettingsModalStore.getState().openSettings()}
        className="bg-background/90 shadow-md backdrop-blur-sm"
      >
        <Settings className="size-3.5" />
      </Button>
    </div>
  )
}
