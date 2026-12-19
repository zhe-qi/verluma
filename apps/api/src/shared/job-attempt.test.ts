import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { requireJobTransition, withJobClaim, type RunAttempt } from './job-attempt.ts'

it.effect('领取后到达的中断不能跳过失败回写，回写只执行一次', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const events: string[] = []
    const claim = Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(release)
      events.push('claimed')
      return 'job'
    })
    const worker = yield* Effect.forkChild(
      withJobClaim(claim, (job, run: RunAttempt) =>
        Effect.gen(function* () {
          const exit = yield* run(Effect.never)
          yield* Effect.yieldNow
          if (Exit.hasInterrupts(exit)) {
            events.push(job + ':cleanup')
          }
          return yield* exit
        }),
      ),
    )
    yield* Deferred.await(started)
    yield* Effect.forkChild(Fiber.interrupt(worker), { startImmediately: true })
    yield* Deferred.succeed(release, undefined)
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(worker)))
    assert.deepEqual(events, ['claimed', 'job:cleanup'])
  }),
)

it.effect('状态更新命中不回查，零行区分任务消失和并发冲突', () =>
  Effect.gen(function* () {
    const row = { id: 'a' }
    assert.strictEqual(
      yield* requireJobTransition([row], '任务', 'done', Effect.die('不应回查')),
      row,
    )
    const missing = yield* Effect.flip(
      requireJobTransition([], '任务', 'done', Effect.succeed(null)),
    )
    assert.strictEqual(missing.code, 'NOT_FOUND')
    const conflict = yield* Effect.flip(
      requireJobTransition([], '任务', 'done', Effect.succeed({ status: 'failed' })),
    )
    assert.strictEqual(conflict.code, 'STATE_TRANSITION_CONFLICT')
    assert.strictEqual(conflict.status, 409)
  }),
)
