import { Effect, type Exit } from 'effect'

import { appError } from '#shared/errors'

/** 领取后仅业务执行可恢复中断，失败、缺陷和中断都先交回受保护的回写段。 */
export type RunAttempt = <A, E, R>(
  work: Effect.Effect<A, E, R>,
) => Effect.Effect<Exit.Exit<A, E>, never, R>

export function withJobClaim<Job, E, R, A, E2, R2>(
  claim: Effect.Effect<Job, E, R>,
  handle: (job: Job, run: RunAttempt) => Effect.Effect<A, E2, R2>,
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(claim, (job) => handle(job, (work) => Effect.exit(restore(work)))),
  )
}

/** 仅在条件写未命中时回查，区分任务不存在与旧 Worker 失去写入资格。 */
export const requireJobTransition = Effect.fnUntraced(function* <T, E, R>(
  rows: readonly T[],
  resource: string,
  to: string,
  current: Effect.Effect<{ readonly status: string } | null, E, R>,
) {
  if (rows[0] !== undefined) {
    return rows[0]
  }
  const job = yield* current
  if (!job) {
    return yield* appError('NOT_FOUND', { resource })
  }
  return yield* appError('STATE_TRANSITION_CONFLICT', { resource, from: job.status, to })
})
