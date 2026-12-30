import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { resolveTabMeta } from '@/app/routing/route-tabs'
import { readDefaultSavedUsersView } from '@/features/system/users/saved-views'
import { readListSearch, validateListSearch } from '@/lib/list-search'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import type { NavigateFn } from '@tanstack/react-router'
import type { z } from 'zod'

import {
  AI_NAVIGATION_TIMEOUT_MS,
  RecordStatusSchema,
  type AiPageReadRequestSchema,
  type AiPageReadResult,
} from '@verluma/contract'

import { sendAiPageReadResponse } from './chat-transport'
import { readTabSearch, resolveAiNavigation, type AiNavigationPath } from './navigation'
import { AI_KEYWORD_SEARCH_PATHNAMES, AI_STATUS_SEARCH_PATHNAMES } from './navigation.gen'
import { captureAiPageContext, isAiPageCurrent, readAiPageContext } from './page-context'

type Context = ReturnType<typeof captureAiPageContext>
type Source = Context & { id: string; text: string }
type Request = z.output<typeof AiPageReadRequestSchema>
type Navigation = NonNullable<Request['navigation']>

function planFilters(
  destination: AiNavigationPath,
  navigation: Navigation,
  source: Context,
  userId: string,
) {
  const { search, inherit, clear = [] } = navigation
  const keywordAllowed = AI_KEYWORD_SEARCH_PATHNAMES.has(destination)
  const statusAllowed = AI_STATUS_SEARCH_PATHNAMES.has(destination)
  if (
    (!keywordAllowed && !statusAllowed) ||
    (inherit && search?.view) ||
    (navigation.clear && !clear.length) ||
    new Set(clear).size !== clear.length ||
    clear.some(
      (key) => search?.[key] !== undefined || !(key === 'keyword' ? keywordAllowed : statusAllowed),
    )
  ) {
    return
  }
  const users = destination === '/system/users'
  const current = source.pageSnapshots[destination]
  const tab = source.tabs.find((item) => item.key === destination)
  const previous = validateListSearch.parse(readTabSearch(tab?.href))
  // 无已登记的实际筛选时，按人工列表的规则解析恢复标签和本机默认视图。
  const defaults = users && !current?.activeFilters ? readDefaultSavedUsersView(userId) : undefined
  const filters = readListSearch(previous, defaults)
  const observed = current?.activeFilters
  const original = observed ?? filters
  const oldKeyword = keywordAllowed ? original.keyword : undefined
  const oldStatus = statusAllowed ? RecordStatusSchema.safeParse(original.status).data : undefined
  const oldDepartment = users && departmentsInstalled ? original.departmentId : undefined
  if (
    users &&
    !inherit &&
    !search?.view &&
    (navigation.confirmScope ||
      oldDepartment ||
      (oldKeyword && !clear.includes('keyword') && oldKeyword !== search?.keyword) ||
      (oldStatus && !clear.includes('status') && oldStatus !== search?.status))
  ) {
    return 'scope'
  }
  const keyword =
    search?.keyword ?? (inherit && !clear.includes('keyword') ? oldKeyword : undefined)
  const status = search?.status ?? (inherit && !clear.includes('status') ? oldStatus : undefined)
  const departmentId = inherit ? oldDepartment : undefined
  const changed = oldKeyword !== keyword || oldStatus !== status || oldDepartment !== departmentId
  if ((changed || filters.page !== 1) && (current?.selectedCount || current?.selectedIds?.length)) {
    return
  }
  const view =
    users && (search?.view || previous.view || (!keyword && !status && !departmentId))
      ? ('all' as const)
      : undefined
  const next = {
    ...previous,
    page: undefined,
    ...(keywordAllowed && { keyword }),
    ...(statusAllowed && { status }),
    ...(users && { departmentId, view }),
  }
  // 公告和回调的 status 是只读业务状态。保留页面登记的值，不套用账号的状态枚举。
  const expected: Record<string, string | undefined> = {
    ...observed,
    ...(keywordAllowed && { keyword }),
    ...(statusAllowed && { status }),
    ...(users && { departmentId }),
  }
  const matches = (actual: Readonly<Record<string, string>>) =>
    Object.entries(expected).every(([key, value]) => actual[key] === value) &&
    (!observed || Object.keys(actual).every((key) => actual[key] === expected[key]))
  return {
    next,
    previous,
    matches,
    changed: changed || filters.page !== 1 || Boolean(search?.view && !previous.view),
  }
}

const UNDO_TIMEOUT_MS = 60_000
let undo:
  | {
      taskId: string
      conversationId: string
      expiresAt: number
      context: Context
      previous: z.output<typeof validateListSearch>
    }
  | undefined

export function canUndoAiPageFilters(taskId: string) {
  return Boolean(
    undo &&
    taskId === undo.taskId &&
    Date.now() < undo.expiresAt &&
    useAiAssistantStore.getState().activeConversationId === undo.conversationId &&
    isAiPageCurrent(undo.context) &&
    resolveAiNavigation(useAuthStore.getState().auth.user, { pathname: undo.context.pathname }),
  )
}

export async function undoAiPageFilters(taskId: string, navigate: NavigateFn) {
  if (!undo || !canUndoAiPageFilters(taskId)) {
    return false
  }
  const { previous, context } = undo
  undo = undefined
  return navigate({
    to: context.pathname,
    replace: true,
    search: () => previous,
  }).then(
    () => true,
    () => false,
  )
}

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
  const { conversationId, taskId, callId, activationId, waitFor } = navigation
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
  const openOnly = waitFor === 'activated'
  if (
    !target ||
    !user ||
    user.mustChangePassword ||
    !isAiPageCurrent(source, pathname) ||
    (openOnly && (navigation.search || navigation.clear))
  ) {
    unavailable()
    return
  }
  const destination = target.pathname
  const result = openOnly ? undefined : planFilters(destination, navigation, source, user.id)
  if (result === 'scope' || (!openOnly && !result)) {
    unavailable(result)
    return
  }
  const plan = result
  const tab = source.tabs.find((item) => item.key === destination)
  const before = source.pageSnapshots[destination]
  const reuse =
    source.pathname === destination &&
    (openOnly ||
      (plan && !plan.changed && before?.activeFilters && plan.matches(before.activeFilters)))
  let entered = false
  let finished = false
  let applied: Context | undefined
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
  function complete(ready: Navigation['waitFor'], result: AiPageReadResult, context: Context) {
    dispose()
    if (plan?.changed) {
      undo = {
        taskId,
        conversationId,
        context: {
          ...context,
          tabs: context.tabs.filter((item) => item.key === destination),
          pageSnapshots: { [destination]: context.pageSnapshots[destination] },
        },
        previous: plan.previous,
        expiresAt: Date.now() + UNDO_TIMEOUT_MS,
      }
      window.setTimeout(() => {
        if (undo?.taskId === taskId) {
          undo = undefined
        }
      }, UNDO_TIMEOUT_MS)
    }
    accept({ ...source, ...context })
    void sendAiPageReadResponse({
      trigger: 'provide-page-context',
      requestId: request.requestId,
      navigation: { ...identity, ready },
      result,
    })
  }
  function check() {
    if (finished) {
      return
    }
    const { activeKey, tabs } = useTabsStore.getState()
    const auth = useAuthStore.getState().auth.user
    if (
      !validTask() ||
      document.hidden ||
      authAccessKey(auth) !== source.access ||
      !resolveAiNavigation(auth, { pathname }) ||
      (applied && !isAiPageCurrent(applied))
    ) {
      fail()
      return
    }
    if (activeKey !== destination) {
      if (entered || !isAiPageCurrent(source)) {
        fail()
      }
      return
    }
    entered = true
    const activeTab = tabs.find((item) => item.key === destination)
    if (!activeTab || activeTab.pendingActivation) {
      return
    }
    if (openOnly) {
      complete(
        'activated',
        {
          status: 'available',
          pathname: destination,
          title: resolveTabMeta(destination).title.slice(0, 128),
        },
        captureAiPageContext(destination),
      )
      return
    }
    const snapshot = useAiAssistantStore.getState().pageSnapshots[destination]
    if (
      !snapshot?.activeFilters ||
      (reuse
        ? snapshot.activeFilters !== before?.activeFilters
        : snapshot.activationId !== activationId)
    ) {
      if (applied || reuse) {
        fail()
      }
      return
    }
    if (snapshot.blocked || !plan?.matches(snapshot.activeFilters)) {
      fail()
      return
    }
    // 同次 React 提交中，筛选和选中项由独立布局副作用登记，等本次提交结束再捕获。
    queueMicrotask(() => {
      if (finished || useAiAssistantStore.getState().pageSnapshots[destination] !== snapshot) {
        return
      }
      applied ??= captureAiPageContext(destination)
      const result = readAiPageContext(request, applied)
      if (!validTask() || !isAiPageCurrent(applied) || result.status !== 'available') {
        fail()
        return
      }
      if (waitFor === 'list' && snapshot.listState !== 'ready') {
        if (snapshot.listState === 'error') {
          complete('filters', result, applied)
        }
        return
      }
      complete(waitFor, result, applied)
    })
  }
  if (reuse) {
    check()
  } else {
    // 跨页时离开来源表格，保持用户选择的面板开合状态与输入焦点。
    if (source.pathname !== destination && useAiAssistantStore.getState().tableTarget) {
      useAiAssistantStore.setState({ tableTarget: null })
    }
    void navigate({
      to: destination,
      search: () => plan?.next ?? readTabSearch(tab?.href),
      state: {
        aiActivationId: openOnly ? undefined : activationId,
        aiHomeVisitId: useAiAssistantStore.getState().homeVisitId,
      },
    }).then(check, fail)
  }
  return dispose
}
