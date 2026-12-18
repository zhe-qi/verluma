import { canUseOptionalAction } from '@/components/can'
import { resolveTabMeta } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import type { z } from 'zod'

import { type AiPageReadResult, type AiPageReadTargetSchema } from '@verluma/contract'

import { resolveAiNavigation } from './navigation'
import { AI_PAGE_SELECTION_PERMISSIONS } from './navigation.gen'

// 离开后回到同一路由也属于新的视图。旧请求失效，已打开的标签仍可被新请求点名读取。
let activation = Symbol()

export function captureAiPageContext(pathname: string) {
  return { pathname, activation, pageSnapshots: useAiAssistantStore.getState().pageSnapshots }
}

export function observeAiPageTabs() {
  const revoke = () => {
    activation = Symbol()
  }
  const unsubscribe = useTabsStore.subscribe(({ tabs, activeKey }, previous) => {
    if (activeKey !== previous.activeKey) {
      revoke()
    }
    if (tabs === previous.tabs) {
      return
    }
    const discarded = previous.tabs
      .filter(
        (old) =>
          !tabs.some((tab) => tab.key === old.key && tab.refreshVersion === old.refreshVersion),
      )
      .map((tab) => tab.key)
    if (discarded.length) {
      useAiAssistantStore.getState().forgetPageSnapshots(discarded)
    }
  })
  const pageDocument = typeof document === 'undefined' ? undefined : document
  pageDocument?.addEventListener('visibilitychange', revoke)
  return () => {
    unsubscribe()
    pageDocument?.removeEventListener('visibilitychange', revoke)
    revoke()
  }
}

export function readAiPageContext(
  target: z.output<typeof AiPageReadTargetSchema>,
  source: ReturnType<typeof captureAiPageContext>,
): AiPageReadResult {
  const pathname = target.pathname ?? source.pathname
  const unavailable = { status: 'unavailable' } as const
  const user = useAuthStore.getState().auth.user
  const allowed = resolveAiNavigation(user, { pathname })
  const { tabs, activeKey } = useTabsStore.getState()
  const tab = tabs.find((entry) => entry.key === pathname)
  const page = useAiAssistantStore.getState().pageSnapshots[pathname]
  if (
    !allowed ||
    !tab ||
    tab.pendingActivation ||
    !page ||
    user?.mustChangePassword ||
    activeKey !== source.pathname ||
    source.activation !== activation ||
    (typeof document !== 'undefined' && document.hidden)
  ) {
    return unavailable
  }
  const identity = {
    status: 'available' as const,
    pathname: allowed.pathname,
    title: resolveTabMeta(pathname).title.slice(0, 128),
  }
  if (
    target.field === 'filters' &&
    page.activeFilters !== undefined &&
    page.activeFilters === source.pageSnapshots[pathname]?.activeFilters
  ) {
    return { ...identity, activeFilters: page.activeFilters }
  }
  if (
    target.field === 'selection' &&
    page.selectedIds !== undefined &&
    page.selectedCount !== undefined
  ) {
    // 保留点名已访问标签的能力，但不能用提问后新选中的行替代原目标。
    const permission = AI_PAGE_SELECTION_PERMISSIONS[allowed.pathname]
    if (
      page.selectedIds !== source.pageSnapshots[pathname]?.selectedIds ||
      !permission ||
      !canUseOptionalAction(user, permission)
    ) {
      return unavailable
    }
    return { ...identity, selectedIds: page.selectedIds, selectedCount: page.selectedCount }
  }
  return unavailable
}
