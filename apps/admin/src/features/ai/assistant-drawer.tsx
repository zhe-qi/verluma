import { evaluateUserPermission } from '@/components/can'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react'

import { DrawerSurface } from './drawer-surface'
import { observeAiPageTabs } from './page-context'

const AssistantThread = lazy(async () => ({
  default: (await import('./assistant-thread')).AssistantThread,
}))

const desktopMedia = '(min-width: 64rem)'

function subscribeDesktop(change: () => void) {
  const query = window.matchMedia(desktopMedia)
  query.addEventListener('change', change)
  return () => query.removeEventListener('change', change)
}

function useDesktop() {
  return useSyncExternalStore(
    subscribeDesktop,
    () => window.matchMedia(desktopMedia).matches,
    () => false,
  )
}

export function AiAssistantDrawer() {
  const user = useAuthStore((state) => state.auth.user)
  const open = useAiAssistantStore((state) => state.open)
  const tableTarget = useAiAssistantStore((state) => state.tableTarget)
  const threadKey = useAiAssistantStore((state) => state.threadKey)
  const historyId = useAiAssistantStore((state) => state.historyId)
  const desktop = useDesktop()
  const canUse = evaluateUserPermission(user, 'ai:use')

  useEffect(() => {
    const store = useAiAssistantStore.getState()
    if (!canUse && (store.open || store.historyId !== undefined)) {
      store.reset()
    }
  }, [canUse])
  useEffect(observeAiPageTabs, [])

  if (!canUse || (!open && historyId === undefined)) {
    return null
  }
  return (
    <Suspense
      fallback={
        <DrawerSurface desktop={desktop} open={open} tableTarget={tableTarget}>
          <p role="status" className="text-muted-foreground px-4 py-3 text-sm">
            {m.common_loading()}
          </p>
        </DrawerSurface>
      }
    >
      <AssistantThread
        key={threadKey}
        threadKey={threadKey}
        historyId={historyId}
        open={open}
        desktop={desktop}
        tableTarget={tableTarget}
      />
    </Suspense>
  )
}
