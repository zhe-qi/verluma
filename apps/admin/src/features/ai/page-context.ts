import { resolveTabMeta } from '@/app/routing/route-tabs'
import { canUseOptionalAction } from '@/components/can'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import type { z } from 'zod'

import { type AiPageReadResult, type AiPageReadTargetSchema } from '@verluma/contract'

import { resolveAiNavigation } from './navigation'
import { AI_PAGE_SELECTION_PERMISSIONS } from './navigation.gen'

// 离开后回到同一路由也属于新的视图。旧请求失效，已打开的标签仍可被新请求点名读取。
let activation = Symbol()

export function captureAiPageContext(pathname: string) {
  return {
    pathname,
    activation,
    threadKey: useAiAssistantStore.getState().threadKey,
    access: authAccessKey(useAuthStore.getState().auth.user),
    tabs: useTabsStore.getState().tabs,
    pageSnapshots: useAiAssistantStore.getState().pageSnapshots,
  }
}

type PageContext = ReturnType<typeof captureAiPageContext>

// 自动操作还要保护页码、排序、抽屉、待提交的搜索输入，以及关闭后重开的同路径标签。
export function isAiPageCurrent(source: PageContext, destination = source.pathname) {
  const { tabs, activeKey } = useTabsStore.getState()
  const { pageSnapshots, threadKey } = useAiAssistantStore.getState()
  return (
    activeKey === source.pathname &&
    source.threadKey === threadKey &&
    source.activation === activation &&
    source.access === authAccessKey(useAuthStore.getState().auth.user) &&
    !document.hidden &&
    [source.pathname, destination].every((path) => {
      const before = source.pageSnapshots[path]
      const now = pageSnapshots[path]
      return (
        source.tabs.find((tab) => tab.key === path) === tabs.find((tab) => tab.key === path) &&
        !before?.blocked &&
        !now?.blocked &&
        before?.activeFilters === now?.activeFilters &&
        before?.selectedIds === now?.selectedIds
      )
    })
  )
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
  const stopForm = useAiAssistantStore.subscribe((current, previous) => {
    const { activeKey } = useTabsStore.getState()
    if (current.pageSnapshots[activeKey]?.blocked && !previous.pageSnapshots[activeKey]?.blocked) {
      revoke()
    }
  })
  const pageDocument = typeof document === 'undefined' ? undefined : document
  const onEdit = (event: Event) => {
    // 防抖与输入法合成期间 URL 还没变化，不能让旧指令在这段时间覆盖输入。
    if (
      event.target instanceof Element &&
      event.target.closest('[data-active-route] [data-slot="table-search"]')
    ) {
      revoke()
    }
  }
  pageDocument?.addEventListener('input', onEdit, true)
  pageDocument?.addEventListener('visibilitychange', revoke)
  return () => {
    unsubscribe()
    stopForm()
    pageDocument?.removeEventListener('input', onEdit, true)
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
    source.access !== authAccessKey(user) ||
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
