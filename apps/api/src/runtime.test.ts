import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Layer, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  captchaLayerStub,
  createHatchetStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import { webhookEvents } from '@verluma/db/schema'
import type { ShutdownSignal } from '@verluma/runtime'

import { createDefaultWebhookAdapters, buildWebhookLayer } from './composition/layers.ts'
import { DbService } from './infra/db.layer.ts'
import { parseEnv } from './infra/env.ts'
import { WebhookService } from './infra/webhook.layer.ts'
import { acquireCoreAppRuntime } from './runtime.ts'
import { bootstrapWorkerEffect } from './worker.ts'

describe('runtime（核心运行时与 Standard Webhooks 适配器）', () => {
  const key = Buffer.alloc(32, 12)
  const config = {
    WEBHOOK_PROVIDER_NAME: 'standard',
    WEBHOOK_VERIFICATION_KEY: 'whsec_' + key.toString('base64'),
  }
  function signedHeaders(id: string, timestamp: number, body: Buffer) {
    return {
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature':
        'v1,' +
        createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64'),
    }
  }
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect.each(['正常停机', '停机释放失败', '启动和释放均失败'])(
    '%s 时保留退出码、清理和脱敏诊断',
    (scenario) =>
      Effect.gen(function* () {
        const example = yield* Effect.promise(() =>
          readFile(resolveWorkspacePath('.env.example'), 'utf8'),
        )
        const env = parseEnv({
          ...parseDotEnv(example),
          NODE_ENV: 'test',
          APP_ROLE: 'worker',
        })
        const shutdownSignal = yield* Deferred.make<ShutdownSignal>()
        const errors: string[] = []
        const codes: number[] = []
        let released = 0
        const exitCode = yield* bootstrapWorkerEffect({
          shutdownSignal,
          drainDelayMs: 0,
          writeError: (line) => errors.push(line),
          setExitCode: (code) => codes.push(code),
          worker: {
            env,
            writeStdout: () => undefined,
            acquireRuntime: (env, options) =>
              acquireCoreAppRuntime(env, {
                ...options,
                dbLayer: harness.dbLayer,
                redisLayer: redisLayerStub(),
                hatchetLayer: createHatchetStub().layer,
                captchaLayer: captchaLayerStub(),
                storageLayer: storageLayerStub(),
              }),
            startWorker: ({ runtime }) =>
              Effect.gen(function* () {
                yield* Scope.addFinalizer(
                  runtime.scope,
                  Effect.sync(() => {
                    released += 1
                  }),
                )
                if (scenario !== '正常停机') {
                  yield* Scope.addFinalizer(
                    runtime.scope,
                    Effect.die(new Error('secret-dispose-token')),
                  )
                }
                if (scenario === '启动和释放均失败') {
                  return yield* Effect.fail(new Error('Worker 测试启动失败'))
                }
              }),
          },
          onReady: () => Deferred.succeed(shutdownSignal, 'SIGTERM'),
        })
        assert.strictEqual(released, 1)
        if (scenario === '正常停机') {
          assert.strictEqual(exitCode, 0)
          assert.deepStrictEqual(codes, [])
          assert.deepStrictEqual(errors, [])
          return
        }
        assert.strictEqual(exitCode, 1)
        assert.deepStrictEqual(codes, [1])
        assert.lengthOf(errors, 1)
        assert.include(errors[0]!, '核心运行时释放失败')
        assert.notInclude(errors[0]!, 'secret-dispose-token')
        if (scenario === '启动和释放均失败') {
          assert.include(errors[0]!, 'Worker 测试启动失败')
        }
      }),
  )

  it('未配置验签密钥时不注册默认回调渠道', () => {
    assert.isEmpty(createDefaultWebhookAdapters({ ...config, WEBHOOK_VERIFICATION_KEY: '' }))
  })

  it('默认入口只接受绑定事件 ID、时间戳和原始字节的 Standard Webhooks 签名', () => {
    const [adapter] = createDefaultWebhookAdapters(config)
    assert.isDefined(adapter)
    const seconds = 1_760_000_000
    const nowMs = seconds * 1000
    const rawBody = Buffer.from('{"id":"payload-id"}')
    const id = 'evt-runtime-001'
    const valid = signedHeaders(id, seconds, rawBody)
    for (const headers of [
      { ...valid, 'webhook-timestamp': undefined },
      signedHeaders(id, seconds - 301, rawBody),
      signedHeaders(id, seconds + 301, rawBody),
      { ...valid, 'webhook-id': 'other' },
      {
        'x-webhook-timestamp': String(seconds),
        'x-webhook-signature': createHmac('sha256', key)
          .update(String(seconds) + '\n')
          .update(rawBody)
          .digest('hex'),
      },
    ]) {
      const result = adapter.verifyAndParse({ rawBody, headers, nowMs })
      assert.isFalse(result.ok)
      assert.strictEqual(result.reply.status, 401)
    }
    const result = adapter.verifyAndParse({ rawBody, headers: valid, nowMs })
    assert.isTrue(result.ok)
    assert.strictEqual(result.event.eventId, id)
  })

  it.effect(
    'WebhookService 挂载默认适配器后：超窗重放直接 401 拒掉且 0 行落库，有效签名正常入库',
    () =>
      Effect.gen(function* () {
        const env = config
        assert.throws(() => buildWebhookLayer(env), /webhookProcessor/)
        const processed: string[] = []
        const stubHatchet = createHatchetStub()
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
          const staleReply = yield* webhook.handleIncoming({
            provider: config.WEBHOOK_PROVIDER_NAME,
            rawBody,
            headers: signedHeaders('evt-runtime-e2e-1', nowSec - 600, rawBody),
            traceId: 'trace-stale',
          })
          assert.strictEqual(staleReply.status, 401)
          assert.strictEqual((yield* db.use((d) => d.select().from(webhookEvents))).length, 0)

          // 当前有效时间窗内回调 -> 204 并落库 1 行
          const okReply = yield* webhook.handleIncoming({
            provider: config.WEBHOOK_PROVIDER_NAME,
            rawBody,
            headers: signedHeaders('evt-runtime-e2e-1', nowSec, rawBody),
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
