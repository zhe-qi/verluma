import { canUseOptionalAction } from '@/components/can'
import { Main } from '@/components/layout/main'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'

import { AgentPage } from './agent-page'
import { useConversationList } from './conversation-history'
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

// 在 Suspense 外并行预取，避免欢迎页交接时最后一个订阅卸载，取消并重发在途请求。
function AgentHomeQueries() {
  const initial = useAiAssistantStore((state) => !state.activeConversationId)
  useQuery({ ...orpc.ai.listModels.queryOptions(), enabled: initial })
  useConversationList(initial)
  return null
}

// Activity 隐藏对话页时只交还展示位置，流、草稿和审批均留在登录布局中。
export function AiAssistantHome() {
  const router = useRouter()
  const ref = useRef<HTMLDivElement>(null)
  const userId = useAuthStore(({ auth }) =>
    canUseOptionalAction(auth.user, 'ai:use') ? auth.user?.id : undefined,
  )
  useEffect(() => {
    if (
      !userId &&
      useAuthStore.getState().auth.user &&
      router.state.location.pathname === '/ai-agent'
    ) {
      void router.navigate({ to: '/dashboard', replace: true })
    }
  }, [router, userId])
  useLayoutEffect(() => {
    const homeTarget = ref.current
    if (!homeTarget || !userId) {
      return
    }
    const homeVisitId = crypto.randomUUID()
    useAiAssistantStore.setState({
      homeVisitId,
      homeTarget,
      tableTarget: null,
      open: true,
      hasOpened: true,
    })
    return () => {
      if (useAiAssistantStore.getState().homeTarget === homeTarget) {
        // 只接续本次对话页发起的跳转，前进、后退不能复用上次访问的标记。
        useAiAssistantStore.setState({
          homeTarget: null,
          homeVisitId: undefined,
          open: router.state.location.state.aiHomeVisitId === homeVisitId,
        })
      }
    }
  }, [router, userId])
  return userId ? (
    <Main fixed fluid className="min-h-0">
      <AgentHomeQueries />
      <div
        ref={ref}
        className="border-border bg-card flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-xl border p-3 sm:p-4"
      />
    </Main>
  ) : null
}

export function useAiWorkbenchPreview() {
  return useAiAssistantStore((state) => state.workbenchPreview)
}

export function clearAiQueries(client: QueryClient) {
  client.removeQueries({ queryKey: orpc.ai.key() })
  client.removeQueries({ queryKey: ['ai-approval-outcomes'] })
  client.removeQueries({ queryKey: [...orpc.auth.me.key(), 'diagnosis'] })
}

export function AiAssistantDrawer() {
  const client = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const open = useAiAssistantStore((state) => state.open)
  const homeTarget = useAiAssistantStore((state) => state.homeTarget)
  const tableTarget = useAiAssistantStore((state) => state.tableTarget)
  const threadKey = useAiAssistantStore((state) => state.threadKey)
  const hasOpened = useAiAssistantStore((state) => state.hasOpened)
  const activeId = useAiAssistantStore((state) => state.activeConversationId)
  const desktop = useDesktop()
  const canUse = canUseOptionalAction(user, 'ai:use')

  useEffect(() => {
    const store = useAiAssistantStore.getState()
    if (!canUse) {
      // 卸载旧订阅后清理重建的空条目。仅有审计权限的用户可能仍在使用审计查询。
      client.removeQueries({ queryKey: orpc.ai.key(), type: 'inactive' })
      if (store.hasOpened) {
        store.reset()
      }
    }
  }, [canUse, client])
  useEffect(observeAiPageTabs, [])

  if (!canUse || !hasOpened) {
    return null
  }
  return (
    <Suspense
      fallback={
        <DrawerSurface desktop={desktop} open={open} tableTarget={tableTarget}>
          {homeTarget && !tableTarget && !activeId ? (
            <AgentPage />
          ) : (
            <p role="status" className="text-muted-foreground px-4 py-3 text-sm">
              {m.common_loading()}
            </p>
          )}
        </DrawerSurface>
      }
    >
      <AssistantThread
        key={threadKey}
        threadKey={threadKey}
        open={open}
        desktop={desktop}
        homeTarget={homeTarget}
        tableTarget={tableTarget}
      />
    </Suspense>
  )
}
