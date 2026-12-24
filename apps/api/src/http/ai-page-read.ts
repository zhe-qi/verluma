import { createHash } from 'node:crypto'

import { Effect } from 'effect'
import type { z } from 'zod'

import { RedisService } from '#infra/redis.layer'
import {
  AiCapabilityRegistry,
  authorizeAiPageRead,
  type AiPageCapability,
} from '#shared/ai-capabilities'
import { authorizeAction } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { tupleKey } from '#shared/tuple-key'
import {
  AI_NAVIGATION_TIMEOUT_MS,
  AI_PAGE_SELECTION_LIMIT,
  OffsetPaginationMetaSchema,
  RecordStatusSchema,
  UuidSchema,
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

function matchesNavigation(
  expected: Navigation,
  page: AiPageCapability,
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
  if (expected.confirmScope) {
    return false
  }
  if (expected.waitFor === 'activated') {
    return navigation.ready === 'activated' && !result.activeFilters && !result.selectedIds
  }
  const { activeFilters } = result
  const { keyword, status, view } = expected.search ?? {}
  return Boolean(
    (navigation.ready === expected.waitFor ||
      (expected.waitFor === 'list' && navigation.ready === 'filters')) &&
    activeFilters &&
    !expected.clear?.some((key) => activeFilters[key] !== undefined) &&
    (!page.search?.includes('status') ||
      activeFilters.status === undefined ||
      RecordStatusSchema.safeParse(activeFilters.status).success) &&
    (activeFilters.departmentId === undefined ||
      UuidSchema.safeParse(activeFilters.departmentId).success) &&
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
        navigation.waitFor !== 'activated' &&
        (!page.search?.length ||
          navigation.clear?.some((key) => !page.search?.includes(key)) ||
          (navigation.search?.status !== undefined && !page.search.includes('status')) ||
          (navigation.search?.keyword !== undefined && !page.search.includes('keyword')))) ||
      (target.field === 'selection' && !page.selectionPermission)
    ) {
      return unavailable
    }
    yield* authorizeAiPageRead(page, target.field)
    const redis = yield* RedisService
    const requestId = crypto.randomUUID()
    const response = Promise.withResolvers<z.output<typeof AiPageReadResponseSchema>>()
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
          (navigation ? !matchesNavigation(navigation, page, input) : input.navigation)
        ) {
          return
        }
        response.resolve(input)
      },
      () => {
        if (!notified) {
          requestPage(requestId, page.pathname)
          notified = true
        }
      },
    )
    const { result, navigation: receipt } = yield* Effect.promise(() => response.promise)
    if (result.status === 'unavailable') {
      return navigation && result.reason ? result : unavailable
    }
    if (navigation?.waitFor === 'activated') {
      return { status: 'available' as const, pathname: page.pathname, title: page.title }
    }
    const { activeFilters, selectedIds } = result
    if (target.field === 'filters' && activeFilters !== undefined) {
      const projected = projectFilters(page, activeFilters)
      return navigation?.waitFor === 'list' &&
        receipt?.ready === 'filters' &&
        projected.status === 'available'
        ? { ...projected, listFailed: true as const }
        : projected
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
    result =
      input.navigation?.ready === 'activated' && !selectedIds && !result.activeFilters
        ? { status: 'available', pathname: page.pathname, title: page.title }
        : selectedIds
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

// 使用已授权的列表查询计划，只提取总数。浏览器回传的条件与查询行均不进入模型或历史快照。
export const countFilteredUsers = Effect.fn('ai.countFilteredUsers')(function* (
  filters: Record<string, string>,
  redactions: ReadonlySet<string>,
) {
  const tool = (yield* AiCapabilityRegistry).getReadTool('queryUsers')
  if (
    !tool ||
    redactions.has('pagination') ||
    redactions.has('total') ||
    Object.keys(filters).some((key) => !['keyword', 'status', 'departmentId'].includes(key))
  ) {
    return
  }
  const plan = yield* Effect.try({
    try: () => tool.parse({ ...filters, page: 1, pageSize: 1 }),
    catch: () => appError('VALIDATION_ERROR'),
  })
  for (const action of new Set([plan.permission, ...plan.requiredReadPermissions])) {
    yield* authorizeAction(action)
  }
  const result = yield* plan.execute()
  return result && typeof result === 'object' && 'pagination' in result
    ? OffsetPaginationMetaSchema.safeParse(result.pagination).data?.total
    : undefined
})
