import { createHmac } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { webhookEvents } from '@verluma/db/schema'

import {
  DEFAULT_WEBHOOK_MAX_CLOCK_SKEW_SECONDS,
  DEFAULT_WEBHOOK_TIMESTAMP_HEADER,
  createDefaultWebhookAdapters,
  buildWebhookLayer,
} from './composition/layers.ts'
import { DbService } from './infra/db.layer.ts'
import { HatchetService } from './infra/hatchet.layer.ts'
import { WebhookService } from './infra/webhook.layer.ts'

describe('runtime（默认 HMAC Webhook 适配器时间戳防重放时间窗护栏）', () => {
  const signingSecret = 'prod-webhook-hmac-secret-at-least-32-chars'
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('未配置 WEBHOOK_HMAC_SECRET 时不注册任何默认回调渠道', () => {
    const adapters = createDefaultWebhookAdapters({
      WEBHOOK_PROVIDER_NAME: 'generic',
      WEBHOOK_HMAC_SECRET: '',
    })
    assert.strictEqual(adapters.length, 0)
  })

  it('默认 HMAC 适配器强制校验 x-webhook-timestamp 防重放时间窗与签名绑定', () => {
    const [adapter] = createDefaultWebhookAdapters({
      WEBHOOK_PROVIDER_NAME: 'generic',
      WEBHOOK_HMAC_SECRET: signingSecret,
    })
    assert.isDefined(adapter)

    const nowMs = 1_760_000_000_000
    const nowSec = Math.floor(nowMs / 1_000)
    const payload = JSON.stringify({ id: 'evt-runtime-001', type: 'payment.paid' })
    const rawBody = Buffer.from(payload, 'utf8')

    // 1. 缺少时间戳头 -> 401 拒绝
    const rawOnlySig = createHmac('sha256', signingSecret).update(rawBody).digest('hex')
    const missingTs = adapter.verifyAndParse({
      rawBody,
      headers: { 'x-webhook-signature': rawOnlySig },
      nowMs,
    })
    assert.isFalse(missingTs.ok)
    assert.strictEqual(missingTs.reply.status, 401)
    assert.include(missingTs.reply.body, '缺少 Webhook 时间戳头')

    // 2. 过期时间戳（超过默认 300 秒窗口）-> 401 拒绝
    const expiredTs = String(nowSec - (DEFAULT_WEBHOOK_MAX_CLOCK_SKEW_SECONDS + 1))
    const expiredSig = createHmac('sha256', signingSecret)
      .update(`${expiredTs}\n${payload}`, 'utf8')
      .digest('hex')
    const expiredRes = adapter.verifyAndParse({
      rawBody,
      headers: {
        'x-webhook-signature': expiredSig,
        [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: expiredTs,
      },
      nowMs,
    })
    assert.isFalse(expiredRes.ok)
    assert.strictEqual(expiredRes.reply.status, 401)
    assert.include(expiredRes.reply.body, '已过期')

    // 3. 未来超窗时间戳（提前超过 300 秒）-> 401 拒绝
    const futureTs = String(nowSec + (DEFAULT_WEBHOOK_MAX_CLOCK_SKEW_SECONDS + 1))
    const futureSig = createHmac('sha256', signingSecret)
      .update(`${futureTs}\n${payload}`, 'utf8')
      .digest('hex')
    const futureRes = adapter.verifyAndParse({
      rawBody,
      headers: {
        'x-webhook-signature': futureSig,
        [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: futureTs,
      },
      nowMs,
    })
    assert.isFalse(futureRes.ok)
    assert.strictEqual(futureRes.reply.status, 401)

    // 4. 时间戳在窗内但签名未绑定 `${timestamp}\n` 前缀 -> 401 拒绝
    const validTs = String(nowSec)
    const unboundSigRes = adapter.verifyAndParse({
      rawBody,
      headers: {
        'x-webhook-signature': rawOnlySig,
        [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: validTs,
      },
      nowMs,
    })
    assert.isFalse(unboundSigRes.ok)
    assert.strictEqual(unboundSigRes.reply.status, 401)
    assert.include(unboundSigRes.reply.body, '签名验证失败')

    // 5. 时间戳在窗内且签名正确绑定 `${timestamp}\n${rawBody}` -> 验签通过
    const validSig = createHmac('sha256', signingSecret)
      .update(`${validTs}\n${payload}`, 'utf8')
      .digest('hex')
    const okRes = adapter.verifyAndParse({
      rawBody,
      headers: {
        'x-webhook-signature': validSig,
        [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: validTs,
      },
      nowMs,
    })
    assert.isTrue(okRes.ok)
    assert.strictEqual(okRes.event.eventId, 'evt-runtime-001')
  })

  it.effect(
    'WebhookService 挂载默认适配器后：超窗重放直接 401 拒掉且 0 行落库，有效签名正常入库',
    () =>
      Effect.gen(function* () {
        const env = {
          WEBHOOK_PROVIDER_NAME: 'generic',
          WEBHOOK_HMAC_SECRET: signingSecret,
        }
        assert.throws(() => buildWebhookLayer(env), /webhookProcessor/)
        const processed: string[] = []
        const stubHatchet = HatchetService.createStub()
        const webhookLayer = buildWebhookLayer(env, (event) =>
          Effect.sync(() => {
            processed.push(event.eventId)
          }),
        ).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(1_760_000_000_000)
          const db = yield* DbService
          const webhook = yield* WebhookService
          const nowMs = yield* Clock.currentTimeMillis
          const nowSec = Math.floor(nowMs / 1_000)
          const payload = JSON.stringify({ id: 'evt-runtime-e2e-1', status: 'ok' })
          const rawBody = Buffer.from(payload, 'utf8')

          // 重放 10 分钟前的旧回调 -> 401 且数据库 0 行
          const staleTs = String(nowSec - 600)
          const staleSig = createHmac('sha256', signingSecret)
            .update(`${staleTs}\n${payload}`, 'utf8')
            .digest('hex')
          const staleReply = yield* webhook.handleIncoming({
            provider: 'generic',
            rawBody,
            headers: {
              'x-webhook-signature': staleSig,
              [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: staleTs,
            },
            traceId: 'trace-stale',
          })
          assert.strictEqual(staleReply.status, 401)
          assert.strictEqual((yield* db.use((d) => d.select().from(webhookEvents))).length, 0)

          // 当前有效时间窗内回调 -> 204 并落库 1 行
          const freshTs = String(nowSec)
          const freshSig = createHmac('sha256', signingSecret)
            .update(`${freshTs}\n${payload}`, 'utf8')
            .digest('hex')
          const okReply = yield* webhook.handleIncoming({
            provider: 'generic',
            rawBody,
            headers: {
              'x-webhook-signature': freshSig,
              [DEFAULT_WEBHOOK_TIMESTAMP_HEADER]: freshTs,
            },
            traceId: 'trace-fresh',
          })
          assert.strictEqual(okReply.status, 204)
          const events = yield* db.use((d) => d.select().from(webhookEvents))
          assert.strictEqual(events.length, 1)
          yield* webhook.processEvent(events[0]!.id)
          assert.deepStrictEqual(processed, ['evt-runtime-e2e-1'])
        }).pipe(
          Effect.provide(Layer.mergeAll(harness.dbLayer, webhookLayer)),
          Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
        )
      }),
  )
})
