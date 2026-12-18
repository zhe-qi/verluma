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
import {
  AI_PAGE_SELECTION_LIMIT,
  AiPageReadResultSchema,
  type AiPageReadResponseSchema,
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

function responseChannel(sessionId: string, requestId: string) {
  const digest = createHash('sha256').update(sessionId).update(requestId).digest('hex')
  return `ai:page:${digest}`
}

export const readAiBrowserPage = Effect.fn('ai.readBrowserPage')(
  function* (
    target: z.output<typeof AiPageReadTargetSchema>,
    sourcePathname: AiPageReadResultPath | null,
    requestPage: (requestId: string, pathname: AiPageReadResultPath) => void,
  ) {
    const request = yield* CurrentRequestContext
    const pathname = target.pathname ?? sourcePathname
    const registry = yield* AiCapabilityRegistry
    const page = pathname ? registry.getPage(pathname) : undefined
    if (
      !request?.sessionId ||
      !page ||
      (target.field === 'selection' && !page.selectionPermission)
    ) {
      return unavailable
    }
    yield* authorizeAiPageRead(page, target.field)
    const redis = yield* RedisService
    const requestId = crypto.randomUUID()
    const response = Promise.withResolvers<string>()
    let notified = false
    yield* redis.subscribeScoped(
      responseChannel(request.sessionId, requestId),
      response.resolve,
      () => {
        if (!notified) {
          requestPage(requestId, page.pathname)
          notified = true
        }
      },
    )
    const raw = yield* Effect.promise(() => response.promise)
    const result = yield* Effect.try(() => AiPageReadResultSchema.parse(JSON.parse(raw)))
    if (result.status === 'unavailable' || result.pathname !== page.pathname) {
      return unavailable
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
  Effect.timeoutOrElse({ duration: 5_000, orElse: () => Effect.succeed(unavailable) }),
)

export const provideAiBrowserPage = Effect.fn('ai.provideBrowserPage')(function* (
  input: z.output<typeof AiPageReadResponseSchema>,
) {
  const request = yield* CurrentRequestContext
  if (!request?.sessionId) {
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
    yield* authorizeAiPageRead(page, selectedIds ? 'selection' : 'filters')
    // 发布前移除未声明的页面数据，订阅端再按本次请求核验路径和字段。
    result = selectedIds
      ? { ...result, title: page.title }
      : result.activeFilters
        ? projectFilters(page, result.activeFilters)
        : unavailable
    if (selectedIds?.length && page.filterVisibleSelectionIds) {
      // 回执请求重新加载了主体。范围收窄时整组选中项失效，避免保留过期总量。
      const scope = resolveDataScope(yield* CurrentActor)
      const visible = yield* page.filterVisibleSelectionIds(selectedIds, scope)
      if (!selectedIds.every((id) => visible.has(id))) {
        result = unavailable
      }
    }
  }
  const redis = yield* RedisService
  yield* redis.publish(responseChannel(request.sessionId, input.requestId), JSON.stringify(result))
})
