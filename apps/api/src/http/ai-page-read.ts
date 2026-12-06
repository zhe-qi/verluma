import { createHash } from 'node:crypto'

import { Effect, Option } from 'effect'
import type { z } from 'zod'

import { RedisService } from '#infra/redis.layer'
import { AiCapabilityRegistry } from '#shared/ai-capabilities'
import { authorizeAction } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentRequestContext } from '#shared/request-context'
import {
  AiPageReadResultSchema,
  type AiPageReadResponseSchema,
  type AiPageReadTargetSchema,
  type AiPageReadResult,
} from '@verluma/contract'

type AiPageReadResultPath = Extract<AiPageReadResult, { status: 'available' }>['pathname']

const unavailable = { status: 'unavailable' } as const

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
    if (!request?.sessionId || !page) {
      return unavailable
    }
    yield* authorizeAction(page.permission)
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
    const { title, activeFilters, selectedIds } = result
    if (target.field === 'filters' && activeFilters !== undefined) {
      return {
        status: 'available',
        pathname: page.pathname,
        title,
        activeFilters,
      } satisfies AiPageReadResult
    }
    if (target.field === 'selection' && selectedIds !== undefined) {
      return {
        status: 'available',
        pathname: page.pathname,
        title,
        selectedIds,
      } satisfies AiPageReadResult
    }
    return unavailable
  },
  Effect.scoped,
  Effect.timeoutOption(5_000),
  Effect.map((result) => Option.getOrElse(result, () => unavailable)),
)

export const provideAiBrowserPage = Effect.fn('ai.provideBrowserPage')(function* (
  input: z.output<typeof AiPageReadResponseSchema>,
) {
  const request = yield* CurrentRequestContext
  if (!request?.sessionId) {
    return yield* appError('UNAUTHORIZED')
  }
  if (input.result.status === 'available') {
    const registry = yield* AiCapabilityRegistry
    const page = registry.getPage(input.result.pathname)
    if (!page) {
      return yield* appError('FORBIDDEN', { action: 'ai:use' })
    }
    yield* authorizeAction(page.permission)
  }
  const redis = yield* RedisService
  yield* redis.publish(
    responseChannel(request.sessionId, input.requestId),
    JSON.stringify(input.result),
  )
})
