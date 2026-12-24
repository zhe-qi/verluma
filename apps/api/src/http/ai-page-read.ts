import { createHash } from 'node:crypto'

import { Effect } from 'effect'
import type { z } from 'zod'

import { RedisService } from '#infra/redis.layer'
import {
  AiCapabilityRegistry,
  authorizeAiPageRead,
  type AiPageCapability,
} from '#shared/ai-capabilities'
import { appError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { tupleKey } from '#shared/tuple-key'
import {
  AI_NAVIGATION_TIMEOUT_MS,
  AI_PAGE_SELECTION_LIMIT,
  AiNavigationSchema,
  AiPageReadResponseSchema,
  type AiPageReadRequestSchema,
  type AiPageReadTargetSchema,
  type AiPageReadResult,
} from '@verluma/contract'

type AiPageReadResultPath = Extract<AiPageReadResult, { status: 'available' }>['pathname']

const unavailable = { status: 'unavailable' } as const

function projectFilters(page: AiPageCapability, filters: Record<string, string>): AiPageReadResult {
  const fields = new Set([...(page.search ?? []), ...(page.observedFilters ?? [])])
  if (!fields.size) {
    return unavailable
  }
  return {
    status: 'available',
    pathname: page.pathname,
    title: page.title,
    activeFilters: Object.fromEntries(Object.entries(filters).filter(([key]) => fields.has(key))),
  }
}

function responseChannel(userId: string, sessionId: string, requestId: string) {
  const digest = createHash('sha256')
    .update(tupleKey(userId, sessionId, requestId))
    .digest('hex')
  return `ai:page:${digest}`
}

function parsePageResponse(raw: string) {
  try {
    return AiPageReadResponseSchema.safeParse(JSON.parse(raw)).data
  } catch {
    return undefined
  }
}

type Navigation = NonNullable<z.output<typeof AiPageReadRequestSchema>['navigation']>

export function planPageNavigation(
  input: unknown,
  turn: { intent: string; navigationTaskId?: string; conversation: { id: string } },
  callId: string,
) {
  const target = AiNavigationSchema.safeParse(input).data
  if (!target || !turn.navigationTaskId || !callId || callId.length > 256) {
    return undefined
  }
  const users = target.pathname === '/system/users'
  const all =
    users && /所有可见|全部可见|所有用户|全部用户|全范围|all (?:visible )?users/i.test(turn.intent)
  const inherit =
    users && /(?:当前|这个|原有|现有)(?:的)?(?:列表|视图)|current (?:list|view)/i.test(turn.intent)
  if (inherit && (all || target.search?.view)) {
    return undefined
  }
  const navigation: Navigation = {
    conversationId: turn.conversation.id,
    taskId: turn.navigationTaskId,
    callId,
    activationId: crypto.randomUUID(),
    search: all ? { ...target.search, view: 'all' } : target.search,
    inherit,
    waitFor:
      /多少|几[条个人]|总数|数量|名单|列出|列表内容|第一[行条个]|加载|how many|count|rows/i.test(
        turn.intent,
      )
        ? 'list'
        : 'filters',
  }
  return { pathname: target.pathname, navigation }
}

// 简单筛选复述以已核实的控件为准，避免模型重放导航。部门标识和搜索原文不写入消息。
export function verifiedUserFilters(intent: string, result: AiPageReadResult) {
  if (
    result.status !== 'available' ||
    result.pathname !== '/system/users' ||
    !result.activeFilters ||
    !/(?:哪些|什么|当前|实际|生效|有哪些).{0,10}(?:筛选|过滤)(?:条件|项)?[呢吗？?。!！\s]*$/u.test(
      intent,
    )
  ) {
    return undefined
  }
  const { status, keyword, departmentId } = result.activeFilters
  if (status && status !== 'disabled' && status !== 'active') {
    return undefined
  }
  if (!keyword && !departmentId && status) {
    return status === 'disabled'
      ? '用户管理已按状态筛选，仅显示停用用户。'
      : '用户管理已按状态筛选，仅显示启用用户。'
  }
  const conditions = [
    status && (status === 'disabled' ? '状态为停用' : '状态为启用'),
    departmentId && '已限定部门',
    keyword && '已应用搜索关键词',
  ].filter(Boolean)
  return conditions.length
    ? '用户管理已应用以下筛选，' + conditions.join('、') + '。'
    : '用户管理当前没有生效的筛选条件。'
}

function matchesNavigation(
  expected: Navigation,
  { navigation, result }: z.output<typeof AiPageReadResponseSchema>,
) {
  if (
    navigation?.conversationId !== expected.conversationId ||
    navigation.taskId !== expected.taskId ||
    navigation.callId !== expected.callId ||
    navigation.activationId !== expected.activationId
  ) {
    return false
  }
  if (result.status === 'unavailable') {
    return navigation.ready === 'unavailable'
  }
  const { activeFilters } = result
  const { keyword, status, view } = expected.search ?? {}
  return Boolean(
    navigation.ready === expected.waitFor &&
    activeFilters &&
    (keyword === undefined || activeFilters.keyword === keyword) &&
    (status === undefined || activeFilters.status === status) &&
    (view !== 'all' ||
      (activeFilters.keyword === keyword &&
        activeFilters.status === status &&
        !activeFilters.departmentId)),
  )
}

export const readAiBrowserPage = Effect.fn('ai.readBrowserPage')(
  function* (
    target: z.output<typeof AiPageReadTargetSchema>,
    sourcePathname: AiPageReadResultPath | null,
    requestPage: (requestId: string, pathname: AiPageReadResultPath) => void,
    navigation?: Navigation,
  ) {
    const request = yield* CurrentRequestContext
    const pathname = target.pathname ?? sourcePathname
    const registry = yield* AiCapabilityRegistry
    const page = pathname ? registry.getPage(pathname) : undefined
    if (
      !request?.sessionId ||
      !request.user ||
      !page ||
      (navigation &&
        (!page.search?.length ||
          (navigation.search?.status !== undefined && !page.search.includes('status')) ||
          (navigation.search?.keyword !== undefined && !page.search.includes('keyword')))) ||
      (target.field === 'selection' && !page.selectionPermission)
    ) {
      return unavailable
    }
    yield* authorizeAiPageRead(page, target.field)
    const redis = yield* RedisService
    const requestId = crypto.randomUUID()
    const response = Promise.withResolvers<AiPageReadResult>()
    let notified = false
    yield* redis.subscribeScoped(
      responseChannel(request.user.id, request.sessionId, requestId),
      (raw) => {
        // 订阅跨实例传输，先验证回执再兑现一次性等待，错误或迟到的值不能抢占本次请求。
        const input = parsePageResponse(raw)
        if (
          !input ||
          input.requestId !== requestId ||
          (input.result.status === 'available' && input.result.pathname !== page.pathname) ||
          (navigation ? !matchesNavigation(navigation, input) : input.navigation)
        ) {
          return
        }
        response.resolve(input.result)
      },
      () => {
        if (!notified) {
          requestPage(requestId, page.pathname)
          notified = true
        }
      },
    )
    const result = yield* Effect.promise(() => response.promise)
    if (result.status === 'unavailable') {
      return navigation && result.reason ? result : unavailable
    }
    const { activeFilters, selectedIds } = result
    if (target.field === 'filters' && activeFilters !== undefined) {
      return projectFilters(page, activeFilters)
    }
    if (target.field === 'selection' && selectedIds !== undefined) {
      const returnedCount = selectedIds.length
      // 旧客户端到达上限后无法判断是否还有其他选中项，避免把样本误报为全部。
      if (result.selectedCount === undefined && returnedCount === AI_PAGE_SELECTION_LIMIT) {
        return unavailable
      }
      const selectedCount = result.selectedCount ?? returnedCount
      return {
        status: 'available' as const,
        pathname: page.pathname,
        title: page.title,
        selectedIds,
        selectedCount,
        returnedCount,
        truncated: returnedCount < selectedCount,
      }
    }
    return unavailable
  },
  Effect.scoped,
  (read, _target, _sourcePathname, _requestPage, navigation) =>
    Effect.timeoutOrElse(read, {
      duration: navigation ? AI_NAVIGATION_TIMEOUT_MS : 5_000,
      orElse: () => Effect.succeed(unavailable),
    }),
)

export const provideAiBrowserPage = Effect.fn('ai.provideBrowserPage')(function* (
  input: z.output<typeof AiPageReadResponseSchema>,
) {
  const request = yield* CurrentRequestContext
  if (!request?.sessionId || !request.user) {
    return yield* appError('UNAUTHORIZED')
  }
  let result = input.result
  if (result.status === 'available') {
    const registry = yield* AiCapabilityRegistry
    const page = registry.getPage(result.pathname)
    if (!page) {
      return yield* appError('FORBIDDEN', { action: 'ai:use' })
    }
    const { selectedIds } = result
    const permissions = yield* authorizeAiPageRead(page, selectedIds ? 'selection' : 'filters')
    // 发布前移除未声明的页面数据，订阅端再按本次请求核验路径和字段。
    result = selectedIds
      ? { ...result, title: page.title }
      : result.activeFilters
        ? projectFilters(page, result.activeFilters)
        : unavailable
    if (selectedIds?.length && page.filterVisibleSelectionIds) {
      // 回执请求重新加载了主体。范围收窄时整组选中项失效，避免保留过期总量。
      const scope = resolveDataScope(yield* CurrentActor, permissions)
      const visible = yield* page.filterVisibleSelectionIds(selectedIds, scope)
      if (!selectedIds.every((id) => visible.has(id))) {
        result = unavailable
      }
    }
  }
  const redis = yield* RedisService
  yield* redis.publish(
    responseChannel(request.user.id, request.sessionId, input.requestId),
    JSON.stringify({ ...input, result }),
  )
})
