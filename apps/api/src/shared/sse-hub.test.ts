import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Effect, Layer } from 'effect'
import { vi } from 'vitest'

import { RedisService } from '#infra/redis.layer'
import { redisLayerStub } from '#testing/stubs/index'

import { SseHubService, type SseEventMessage, type SseHubLayerOptions } from './sse-hub.ts'

type NoticeFilter = NonNullable<SseHubLayerOptions['filterNoticeRecipients']>
type Subscriber = (message: SseEventMessage) => void

const event = { event: 'export.completed', data: { jobId: 'job-1' } }
const notice = { event: 'notice.published', data: { title: '定向公告' } }
const audience: Parameters<SseHubService['Service']['publishNotice']>[0] = {
  targetScope: 'roles',
  targetRoleIds: ['01900000-0000-7000-8000-000000000001'],
  targetDepartmentIds: [],
}

describe('SseHubService', () => {
  it.effect('按作用域发布事件和公告，公告筛选仅收到作用域内的去重用户', () =>
    Effect.gen(function* () {
      const filterNoticeRecipients = vi.fn<NoticeFilter>((_audience, ids) =>
        Effect.succeed(ids.filter((id) => id === 'shared-user')),
      )
      const hub = Context.get(
        yield* Layer.build(SseHubService.layer({ filterNoticeRecipients })),
        SseHubService,
      )
      const receiveA = vi.fn<Subscriber>()
      const receiveOtherTabA = vi.fn<Subscriber>()
      const receiveB = vi.fn<Subscriber>()
      const receiveUnscoped = vi.fn<Subscriber>()
      const receiveEmptyScope = vi.fn<Subscriber>()
      const receiveNonRecipient = vi.fn<Subscriber>()

      hub.subscribe('shared-user', receiveA, { scope: 'tenant-a' })
      hub.subscribe('shared-user', receiveOtherTabA, { scope: 'tenant-a' })
      hub.subscribe('shared-user', receiveB, { scope: 'tenant-b' })
      hub.subscribe('b-only', receiveB, { scope: 'tenant-b' })
      hub.subscribe('unscoped', receiveUnscoped)
      hub.subscribe('empty-scope', receiveEmptyScope, { scope: '' })
      hub.subscribe('non-recipient', receiveNonRecipient, { scope: 'tenant-a' })

      yield* hub.publishScope('tenant-a', event)
      yield* hub.publishScope('tenant-a', { ...event, event: 'invalid\nevent' })
      yield* hub.publishScope('', event)
      yield* hub.disconnectScope('')
      assert.strictEqual(hub.getStats().totalConnections, 7)
      yield* hub.publishNotice(audience, notice, { scope: '' })
      yield* hub.publishNotice(audience, notice, { scope: 'tenant-missing' })
      yield* hub.publishNotice(audience, notice, { scope: 'tenant-a' })

      assert.deepStrictEqual(filterNoticeRecipients.mock.calls, [
        [audience, ['shared-user', 'non-recipient']],
      ])
      assert.deepStrictEqual(receiveA.mock.calls, [[event], [notice]])
      assert.deepStrictEqual(receiveOtherTabA.mock.calls, [[event], [notice]])
      assert.deepStrictEqual(receiveNonRecipient.mock.calls, [[event]])
      assert.deepStrictEqual(receiveB.mock.calls, [])
      assert.deepStrictEqual(receiveUnscoped.mock.calls, [])
      assert.deepStrictEqual(receiveEmptyScope.mock.calls, [])
    }),
  )

  it.effect('按作用域断开连接并释放计数，取消订阅后不会残留在作用域索引', () =>
    Effect.gen(function* () {
      const hub = yield* SseHubService
      const receiveA = vi.fn<Subscriber>()
      const receiveB = vi.fn<Subscriber>()
      const receiveUnsubscribed = vi.fn<Subscriber>()
      const disconnectA = vi.fn<() => void>()
      const disconnectB = vi.fn<() => void>()
      const disconnectUnsubscribed = vi.fn<() => void>()
      const unsubscribeA = hub.subscribe('shared-user', receiveA, {
        scope: 'tenant-a',
        sessionId: 'session-a',
        onDisconnect: disconnectA,
      })
      const unsubscribe = hub.subscribe('shared-user', receiveUnsubscribed, {
        scope: 'tenant-a',
        onDisconnect: disconnectUnsubscribed,
      })
      hub.subscribe('shared-user', receiveB, { scope: 'tenant-b', onDisconnect: disconnectB })

      assert.strictEqual(hub.getStats().totalConnections, 3)
      assert.isNull(hub.subscribe('shared-user', vi.fn<Subscriber>(), { scope: 'tenant-a' }))
      unsubscribe?.()
      yield* hub.publishScope('tenant-a', event)
      yield* hub.disconnectScope('tenant-a')
      yield* hub.disconnectScope('tenant-a')
      yield* hub.disconnectSession('session-a')
      unsubscribeA?.()
      yield* hub.publishScope('tenant-a', event)
      yield* hub.publishScope('tenant-b', event)

      assert.strictEqual(hub.getStats().totalConnections, 1)
      assert.strictEqual(hub.getStats().onlineUsers, 1)
      assert.isNotNull(hub.subscribe('shared-user', vi.fn<Subscriber>(), { scope: 'tenant-a' }))
      assert.strictEqual(disconnectA.mock.calls.length, 1)
      assert.deepStrictEqual(receiveA.mock.calls, [[event]])
      assert.deepStrictEqual(receiveB.mock.calls, [[event]])
      assert.deepStrictEqual(receiveUnsubscribed.mock.calls, [])
      assert.deepStrictEqual(disconnectB.mock.calls, [])
      assert.deepStrictEqual(disconnectUnsubscribed.mock.calls, [])
    }).pipe(Effect.provide(SseHubService.layer({ maxTotal: 3, maxPerUser: 3 }))),
  )

  it.effect('无作用域时保留按用户发布、全量广播和按用户或会话断开行为', () =>
    Effect.gen(function* () {
      const hub = yield* SseHubService
      const receiveFirst = vi.fn<Subscriber>()
      const receiveSecond = vi.fn<Subscriber>()
      const receiveOther = vi.fn<Subscriber>()
      const disconnectFirst = vi.fn<() => void>()
      const disconnectSecond = vi.fn<() => void>()
      const disconnectOther = vi.fn<() => void>()
      hub.subscribe('user-1', receiveFirst, {
        sessionId: 'session-1',
        onDisconnect: disconnectFirst,
      })
      hub.subscribe('user-1', receiveSecond, {
        sessionId: 'session-2',
        onDisconnect: disconnectSecond,
      })
      hub.subscribe('user-2', receiveOther, { onDisconnect: disconnectOther })

      yield* hub.publish('user-1', event)
      yield* hub.publishAll(event)
      yield* hub.disconnectSession('session-1')
      yield* hub.publish('user-1', event)
      yield* hub.disconnectUser('user-1')
      yield* hub.publishAll(event)

      assert.deepStrictEqual(receiveFirst.mock.calls, [[event], [event]])
      assert.deepStrictEqual(receiveSecond.mock.calls, [[event], [event], [event]])
      assert.deepStrictEqual(receiveOther.mock.calls, [[event], [event]])
      assert.strictEqual(disconnectFirst.mock.calls.length, 1)
      assert.strictEqual(disconnectSecond.mock.calls.length, 1)
      assert.deepStrictEqual(disconnectOther.mock.calls, [])
      assert.strictEqual(hub.getStats().totalConnections, 1)
    }).pipe(Effect.provide(SseHubService.layer())),
  )

  it.effect('通过共享 Redis 跨实例按作用域广播、通知和断开连接', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const redisLayer = Layer.succeed(RedisService, redis)
        const senderLayer = SseHubService.layer().pipe(Layer.provide(redisLayer))
        const filterNoticeRecipients = vi.fn<NoticeFilter>((_audience, ids) => Effect.succeed(ids))
        const receiverLayer = SseHubService.layer({ filterNoticeRecipients }).pipe(
          Layer.provide(redisLayer),
        )
        const sender = Context.get(yield* Layer.build(senderLayer), SseHubService)
        const receiver = Context.get(yield* Layer.build(receiverLayer), SseHubService)
        const noticeReceived = yield* Deferred.make<SseEventMessage>()
        const receiveA = vi.fn<Subscriber>((message) => {
          if (message.event === notice.event) {
            Deferred.doneUnsafe(noticeReceived, Effect.succeed(message))
          }
        })
        const receiveB = vi.fn<Subscriber>()
        const receiveUnscoped = vi.fn<Subscriber>()
        const disconnectA = vi.fn<() => void>()
        const disconnectB = vi.fn<() => void>()
        const disconnectUnscoped = vi.fn<() => void>()

        receiver.subscribe('shared-user', receiveA, {
          scope: 'tenant-a',
          onDisconnect: disconnectA,
        })
        receiver.subscribe('shared-user', receiveB, {
          scope: 'tenant-b',
          onDisconnect: disconnectB,
        })
        receiver.subscribe('b-only', receiveB, { scope: 'tenant-b', onDisconnect: disconnectB })
        receiver.subscribe('unscoped', receiveUnscoped, { onDisconnect: disconnectUnscoped })

        yield* sender.publishScope('tenant-a', event)
        yield* sender.publishNotice(audience, notice, { scope: 'tenant-a' })
        assert.deepStrictEqual(yield* Deferred.await(noticeReceived), notice)
        yield* sender.disconnectScope('tenant-a')
        yield* sender.publishScope('tenant-a', event)
        yield* sender.publishScope('tenant-b', event)

        assert.deepStrictEqual(filterNoticeRecipients.mock.calls, [[audience, ['shared-user']]])
        assert.deepStrictEqual(receiveA.mock.calls, [[event], [notice]])
        assert.deepStrictEqual(receiveB.mock.calls, [[event], [event]])
        assert.deepStrictEqual(receiveUnscoped.mock.calls, [])
        assert.strictEqual(disconnectA.mock.calls.length, 1)
        assert.deepStrictEqual(disconnectB.mock.calls, [])
        assert.deepStrictEqual(disconnectUnscoped.mock.calls, [])
        assert.strictEqual(receiver.getStats().totalConnections, 3)
      }),
    ).pipe(Effect.provide(redisLayerStub())),
  )
})
