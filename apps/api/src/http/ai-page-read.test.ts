import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { AuthzService } from '#infra/authz.layer'
import { RedisService } from '#infra/redis.layer'
import { AiCapabilityRegistry } from '#shared/ai-capabilities'
import { CurrentRequestContext } from '#shared/request-context'
import { redisLayerStub } from '#testing/stubs/index'

import { readAiBrowserPage } from './ai-page-read.ts'

it.effect('页面读取拒绝越权访问，等待五秒仍无回传时退订并返回不可用', () =>
  Effect.gen(function* () {
    const redis = yield* RedisService
    using subscribe = vi.spyOn(redis, 'subscribeScoped')
    const requestPage = vi.fn<Parameters<typeof readAiBrowserPage>[2]>()
    const read = (isSuperAdmin: boolean) =>
      readAiBrowserPage({ field: 'filters' }, '/system/users', requestPage).pipe(
        Effect.provideService(CurrentRequestContext, {
          traceId: randomUUID(),
          sessionId: randomUUID(),
          authMode: 'cookie',
          ipAddress: null,
          userAgent: null,
          user: {
            id: randomUUID(),
            name: '测试用户',
            email: null,
            departmentId: null,
            visibleDepartmentIds: [],
            isDisabled: false,
            isSuperAdmin,
            dataScope: 'ALL',
            roles: [],
          },
        }),
      )
    const denied = yield* Effect.flip(read(false))
    assert.include(denied, { code: 'FORBIDDEN', status: 403 })
    assert.isEmpty(subscribe.mock.calls)
    const pending = yield* Effect.forkChild(read(true))
    yield* TestClock.adjust(4_999)
    assert.isUndefined(pending.pollUnsafe())
    assert.lengthOf(requestPage.mock.calls, 1)
    assert.lengthOf(subscribe.mock.calls, 1)
    yield* TestClock.adjust(1)
    assert.deepEqual(yield* Fiber.join(pending), { status: 'unavailable' })
    assert.strictEqual(yield* redis.publish(subscribe.mock.calls[0]![0], '{}'), 0)
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        redisLayerStub(),
        AuthzService.layer,
        AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
      ),
    ),
  ),
)
