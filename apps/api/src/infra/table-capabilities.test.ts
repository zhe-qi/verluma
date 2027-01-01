import { Effect } from 'effect'
import { expect, it } from 'vitest'

import { redisLayerStub } from '#testing/stubs/redis.stub'

import { RedisService } from './redis.layer.ts'
import { CsvService, transferFormats } from './table-capabilities.ts'

it('分进程时 API 只接受已通过本机检查且有 Worker 心跳的格式', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const state = yield* RedisService
      const api = transferFormats.pipe(Effect.provide(CsvService.live('api')))
      expect(yield* api).toEqual([])
      const worker = yield* transferFormats.pipe(Effect.provide(CsvService.live('worker')))
      expect(worker.length).toBeGreaterThan(0)
      expect(yield* api).toEqual(worker)
      yield* state.set('transfers:formats:v3', 'xlsx,unknown', 15)
      expect(yield* api).toEqual(worker.filter((format) => format === 'xlsx'))
      yield* state.set('transfers:formats:v3', '', 15)
      expect(yield* api).toEqual([])
    }).pipe(Effect.provide(redisLayerStub())),
  )
})
