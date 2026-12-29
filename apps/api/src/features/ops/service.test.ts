import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { WebhookService } from '#infra/webhook.layer'
import { appError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, createHatchetStub, redisLayerStub } from '#testing/stubs/index'
import { outboxEvents, webhookEvents } from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import {
  getRuntimeStatus,
  invalidateAuthzCache,
  listCacheKeys,
  replayWebhookEvent,
  listWebhookEvents,
} from './service.ts'

describe('管理运维服务', () => {
  const actor: AuthenticatedUser = {
    id: SEED_IDS.userSuperAdmin,
    email: 'admin@verluma.dev',
    name: '测试管理员',
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    roles: [],
  }

  it.effect('首次采集运行状态时，事件循环最小延迟不超过最大延迟', () =>
    Effect.gen(function* () {
      const { eventLoop } = yield* getRuntimeStatus()
      assert.isAtMost(eventLoop.minMs, eventLoop.maxMs)
    }),
  )

  it.effect('验证码键名对列表与关键词查询均不可见，并发失效返回相邻版本', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      yield* redis.set('captcha:cap:challenge:private-challenge-id', 'challenge', 60)
      yield* redis.set('captcha:cap:token:private-token-id', 'token', 60)
      const page = yield* listCacheKeys({
        namespace: 'captcha:',
        keyword: 'private-token-id',
        cursor: '0',
        limit: 10,
      })
      assert.deepStrictEqual(
        page.items.map((item) => item.key),
        ['captcha:[REDACTED:1]', 'captcha:[REDACTED:2]'],
      )
      assert.notInclude(JSON.stringify(page), 'private-')

      const versions = yield* Effect.all([invalidateAuthzCache(), invalidateAuthzCache()], {
        concurrency: 2,
      })
      assert.deepStrictEqual(
        versions
          .toSorted((a, b) => a.currentVersion - b.currentVersion)
          .map(({ previousVersion, currentVersion }) => [previousVersion, currentVersion]),
        [
          [0, 1],
          [1, 2],
        ],
      )
    }).pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(Layer.merge(redisLayerStub(), auditLayerStub())),
    ),
  )

  describe('Webhook 查询', () => {
    let harness: PgliteTestHarness
    beforeAll(async () => {
      harness = await createPgliteTestHarness()
    })
    afterAll(async () => {
      await harness.close()
    })

    it.effect('审计失败回滚重放预留与发件箱，重试提交后只派发一次', () => {
      const hatchet = createHatchetStub()
      const layer = WebhookService.layer({ onProcess: () => Effect.void }).pipe(
        Layer.provide(Layer.merge(harness.dbLayer, hatchet.layer)),
      )
      return Effect.gen(function* () {
        const db = yield* DbService
        const receivedAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
        const [event] = yield* db.use((d) =>
          d
            .insert(webhookEvents)
            .values({
              provider: 'audit',
              merchantAccount: 'test',
              eventId: 'atomic-replay',
              status: 'failed',
              attempts: 5,
              payload: {},
              receivedAt,
            })
            .returning(),
        )
        const replay = replayWebhookEvent(event!.id)
        const error = yield* Effect.flip(
          replay.pipe(
            Effect.provideService(AuditService, {
              record: () => appError('INTERNAL_SERVER_ERROR'),
            }),
          ),
        )
        assert.equal(error.code, 'INTERNAL_SERVER_ERROR')
        assert.isEmpty(hatchet.controller.enqueued)
        assert.equal(yield* db.use((d) => d.$count(outboxEvents)), 0)
        assert.deepEqual(yield* db.use((d) => d.select().from(webhookEvents)), [event])
        assert.equal((yield* replay).outcome, 'queued')
        assert.equal((yield* Effect.flip(replay)).code, 'STATE_TRANSITION_CONFLICT')
        assert.equal(yield* db.use((d) => d.$count(outboxEvents)), 1)
        assert.lengthOf(hatchet.controller.enqueued, 1)
      }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.mergeAll(layer, harness.dbLayer, auditLayerStub())),
        Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      )
    })

    it.effect('按契约排序字段和方向分页', () =>
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const receivedAt = Temporal.Instant.fromEpochMilliseconds(
              yield* Clock.currentTimeMillis,
            )
            const event = {
              provider: 'ordering',
              merchantAccount: 'test',
              payload: {},
              receivedAt,
            }
            yield* db.use((d) =>
              d.insert(webhookEvents).values([
                { ...event, eventId: 'multiple', attempts: 2 },
                { ...event, eventId: 'first', attempts: 0 },
                { ...event, eventId: 'single', attempts: 1 },
              ]),
            )
            const defaults = {
              page: 1,
              pageSize: 2,
              sortBy: 'receivedAt',
              sortOrder: 'desc',
            } as const
            const first = yield* listWebhookEvents(defaults)
            const second = yield* listWebhookEvents({ ...defaults, page: 2 })
            const empty = yield* listWebhookEvents({ ...defaults, page: 3 })
            assert.strictEqual(first.pagination.total, 3)
            assert.strictEqual(second.pagination.total, 3)
            assert.strictEqual(empty.pagination.total, 3)
            assert.isEmpty(empty.items)
            const ids = [...first.items, ...second.items].map((item) => item.id)
            assert.deepStrictEqual(ids, [...new Set(ids)].sort().reverse())
            const input = {
              provider: 'ordering',
              page: 1,
              pageSize: 2,
              sortBy: 'attempts',
            } as const
            const asc = yield* listWebhookEvents({ ...input, sortOrder: 'asc' })
            const desc = yield* listWebhookEvents({ ...input, sortOrder: 'desc' })
            assert.deepStrictEqual(
              asc.items.map(({ attempts }) => attempts),
              [0, 1],
            )
            assert.deepStrictEqual(
              desc.items.map(({ attempts }) => attempts),
              [2, 1],
            )
          }),
        )
        .pipe(Effect.provide(harness.dbLayer)),
    )
  })
})
