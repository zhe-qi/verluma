import { installed as departmentsInstalled } from '@/config/departments.gen'
import { readDefaultSavedUsersView } from '@/features/system/users/saved-views'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import type { NavigateFn } from '@tanstack/react-router'
import type { z } from 'zod'

import {
  AI_NAVIGATION_TIMEOUT_MS,
  RecordStatusSchema,
  type AiPageReadRequestSchema,
} from '@verluma/contract'

import { sendAiPageReadResponse } from './chat-transport'
import { resolveAiNavigation } from './navigation'
import { captureAiPageContext, readAiPageContext } from './page-context'

type Source = ReturnType<typeof captureAiPageContext> & { id: string; text: string }
type Request = z.output<typeof AiPageReadRequestSchema>

// 每个请求只允许一次目标激活。先订阅再导航，避免复用同一路由时漏掉同步登记的筛选。
export function continueOnPage(
  request: Request,
  source: Source,
  navigate: NavigateFn,
  isCurrent: () => boolean,
  accept: (next: Source) => void,
) {
  const { navigation, pathname } = request
  if (!navigation || !pathname || request.field !== 'filters') {
    return
  }
  const { conversationId, taskId, callId, activationId, inherit, waitFor } = navigation
  const identity = { conversationId, taskId, callId, activationId }
  const user = useAuthStore.getState().auth.user
  const validTask = () =>
    isCurrent() &&
    source.id === taskId &&
    useAiAssistantStore.getState().activeConversationId === conversationId &&
    useAuthStore.getState().auth.user?.id === user?.id
  if (!validTask()) {
    return
  }
  const target = resolveAiNavigation(user, { pathname, search: navigation.search })
  const before = source.pageSnapshots[pathname]
  const changed = (path: string) => {
    const from = source.pageSnapshots[path]
    const now = useAiAssistantStore.getState().pageSnapshots[path]
    return from?.activeFilters !== now?.activeFilters || from?.selectedIds !== now?.selectedIds
  }
  const unavailable = (reason?: 'scope') => {
    if (validTask()) {
      void sendAiPageReadResponse({
        trigger: 'provide-page-context',
        requestId: request.requestId,
        navigation: { ...identity, ready: 'unavailable' },
        result: { status: 'unavailable', reason },
      })
    }
  }
  if (
    !target ||
    user?.mustChangePassword ||
    document.hidden ||
    source.activation !== captureAiPageContext(source.pathname).activation ||
    useTabsStore.getState().activeKey !== source.pathname ||
    changed(source.pathname) ||
    changed(pathname)
  ) {
    unavailable()
    return
  }
  // 只能从用户实际看过的列表或本机默认视图继承部门，模型不能传入部门 ID。
  const destination = target.pathname
  const defaults =
    destination === '/system/users' && !before?.activeFilters
      ? readDefaultSavedUsersView(user?.id)
      : undefined
  const previous = before?.activeFilters
  if (
    !inherit &&
    destination === '/system/users' &&
    !target.search?.view &&
    target.search &&
    ((departmentsInstalled && (previous?.departmentId || defaults?.departmentId)) ||
      (previous?.keyword && target.search.keyword === undefined) ||
      ((previous?.status || defaults?.status) && target.search.status === undefined))
  ) {
    unavailable('scope')
    return
  }
  const departmentId =
    inherit && departmentsInstalled ? (previous?.departmentId ?? defaults?.departmentId) : undefined
  const keyword = target.search?.keyword ?? (inherit ? previous?.keyword : undefined)
  const status =
    target.search?.status ??
    (inherit
      ? (RecordStatusSchema.safeParse(previous?.status).data ?? defaults?.status)
      : undefined)
  const view = inherit && !status && !keyword && !departmentId ? 'all' : target.search?.view
  let entered = false
  let finished = false
  let applied: ReturnType<typeof captureAiPageContext> | undefined
  const timeout = window.setTimeout(fail, AI_NAVIGATION_TIMEOUT_MS - 1_000)
  const stopTabs = useTabsStore.subscribe(check)
  const stopAssistant = useAiAssistantStore.subscribe(check)
  const stopAuth = useAuthStore.subscribe(check)
  document.addEventListener('visibilitychange', fail)

  function dispose() {
    if (finished) {
      return
    }
    finished = true
    window.clearTimeout(timeout)
    stopTabs()
    stopAssistant()
    stopAuth()
    document.removeEventListener('visibilitychange', fail)
  }
  function fail() {
    if (!finished) {
      dispose()
      unavailable()
    }
  }
  function check() {
    if (finished) {
      return
    }
    const { activeKey } = useTabsStore.getState()
    const auth = useAuthStore.getState().auth.user
    if (!validTask() || auth?.mustChangePassword || !resolveAiNavigation(auth, { pathname })) {
      fail()
      return
    }
    if (activeKey !== destination) {
      if (entered || activeKey !== source.pathname || changed(source.pathname)) {
        fail()
      }
      return
    }
    entered = true
    const snapshot = useAiAssistantStore.getState().pageSnapshots[destination]
    if (snapshot?.activationId !== activationId || !snapshot.activeFilters) {
      if (applied) {
        fail()
      }
      return
    }
    const actual = snapshot.activeFilters
    if (
      (keyword !== undefined && actual.keyword !== keyword) ||
      (status !== undefined && actual.status !== status) ||
      (destination === '/system/users' &&
        (view === 'all' || inherit) &&
        (actual.departmentId !== departmentId ||
          actual.keyword !== keyword ||
          actual.status !== status))
    ) {
      fail()
      return
    }
    // 同次 React 提交中，筛选和选中项由独立布局副作用登记，等本次提交结束再捕获。
    queueMicrotask(() => {
      if (finished) {
        return
      }
      const page = useAiAssistantStore.getState().pageSnapshots[destination]
      if (page !== snapshot) {
        return
      }
      applied ??= captureAiPageContext(destination)
      const result = readAiPageContext(request, applied)
      if (
        result.status !== 'available' ||
        page.selectedIds !== applied.pageSnapshots[destination]?.selectedIds ||
        (waitFor === 'list' && page.listState === 'error')
      ) {
        fail()
        return
      }
      if (waitFor === 'list' && page.listState !== 'ready') {
        return
      }
      dispose()
      accept({ ...source, ...applied })
      void sendAiPageReadResponse({
        trigger: 'provide-page-context',
        requestId: request.requestId,
        navigation: { ...identity, ready: waitFor },
        result,
      })
    })
  }
  useAiAssistantStore.getState().show()
  void navigate({
    to: target.pathname,
    search: () => ({ keyword, status, departmentId, view }),
    state: {
      aiActivationId: activationId,
      aiHomeVisitId: useAiAssistantStore.getState().homeVisitId,
    },
  }).then(check, fail)
  return dispose
}
