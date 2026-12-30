import type { JsonObject } from '@hatchet-dev/typescript-sdk/v1'
import { and, isNotNull, isNull } from 'drizzle-orm'
import { Cause, Effect, Option, Queue } from 'effect'
import { z } from 'zod'

import { CurrentRequestContext } from '#shared/request-context'
import { outboxEvents } from '@verluma/db/schema'
import { CurrentWideEvent } from '@verluma/runtime'

import { CurrentTx, DbService, type DbServiceShape } from './db.layer.ts'
import { linkDevTasks } from './dev-events.ts'
import {
  defineEffectTask,
  HatchetService,
  type EffectTaskDescriptor,
  type HatchetServiceShape,
} from './hatchet.layer.ts'
import {
  claimWorkflowIntents,
  finishWorkflowIntent,
  pruneDeliveredIntents,
  readOutboxBacklog,
  type ClaimedWorkflowIntent,
} from './outbox.repo.ts'

const deliver = Effect.fn('outbox.deliver')(function* (
  db: DbServiceShape,
  hatchet: HatchetServiceShape,
  task: EffectTaskDescriptor,
  row: ClaimedWorkflowIntent,
) {
  const parsed = task.inputSchema.safeParse({ ...row.input, outboxEventId: row.id })
  let failure: string | null = null
  if (parsed.success) {
    // SDK 的 runNoWait 等到引擎确认运行 ID。metadata 仅用于追踪，重复运行由消费者按业务主键去重。
    const ack = yield* hatchet
      .runNoWait(task, parsed.data, {
        ...(row.trace_id !== null && { traceId: row.trace_id }),
        metadata: { outboxEventId: row.id },
      })
      .pipe(Effect.timeoutOption('4 seconds'), Effect.result)
    if (ack._tag === 'Failure') {
      failure = `Hatchet 投递失败（${ack.failure.code}）：${task.name}`
    } else if (Option.isNone(ack.success)) {
      failure = `Hatchet 确认超时：${task.name}`
    }
  } else {
    failure = `工作流载荷与注册契约不符：${task.name}`
  }
  const updated = yield* Effect.uninterruptible(
    finishWorkflowIntent(db, row, failure, !parsed.success),
  )
  if (failure !== null) {
    const wide = yield* CurrentWideEvent
    wide?.addField('outboxLastFailure', failure)
  }
  return updated.length === 1 && failure === null
})

/** 常驻投递器只接收已提交的意图 ID。队满、停机或领取失败均由定时任务从数据库恢复。 */
export const makeOutboxWakeup = Effect.fnUntraced(function* (
  db: DbServiceShape,
  hatchet: HatchetServiceShape,
  task: EffectTaskDescriptor,
) {
  const queue = yield* Effect.acquireRelease(Queue.dropping<string>(32), Queue.shutdown)
  const dispatch = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* claimWorkflowIntents(db, [task.name], [id])
    if (row) {
      yield* deliver(db, hatchet, task, row)
    }
  })
  const worker = Queue.take(queue).pipe(
    Effect.flatMap((id) =>
      dispatch(id).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning('后台投递异常，等待发件箱补投', {
                task: task.name,
                outboxEventId: id,
              }),
        ),
      ),
    ),
    Effect.forever,
    Effect.provideService(CurrentTx, undefined),
    Effect.provideService(CurrentRequestContext, undefined),
    Effect.provideService(CurrentWideEvent, undefined),
  )
  for (let i = 0; i < 4; i++) {
    yield* Effect.forkScoped(worker)
  }
  return (ids: readonly string[]) => Queue.offerAll(queue, ids).pipe(Effect.asVoid)
})

/** 在业务写入的同一事务记录意图。即时尝试与定时任务共用领取协议，进程退出后租约自动到期。 */
export const recordWorkflowIntents = Effect.fn('outbox.record')(function* <
  T extends JsonObject & { outboxEventId?: string },
>(
  db: DbServiceShape,
  hatchet: HatchetServiceShape,
  task: EffectTaskDescriptor<T>,
  intents: readonly {
    subjectId: string
    dedupeKey: string | null
    input: Omit<NoInfer<T>, 'outboxEventId'>
  }[],
  traceId?: string,
  wakeup?: (ids: readonly string[]) => Effect.Effect<void>,
) {
  if (intents.length === 0) {
    return []
  }
  const originTraceId = traceId ?? (yield* CurrentRequestContext)?.traceId ?? null
  const inserted = yield* db.use((d) =>
    d
      .insert(outboxEvents)
      .values(intents.map((intent) => ({ ...intent, taskName: task.name, traceId: originTraceId })))
      .onConflictDoNothing({
        target: [outboxEvents.taskName, outboxEvents.dedupeKey],
        where: and(isNull(outboxEvents.deliveredAt), isNotNull(outboxEvents.dedupeKey)),
      })
      .returning({ id: outboxEvents.id, subjectId: outboxEvents.subjectId }),
  )
  if (inserted.length > 0 && hatchet.outboxDeliveryEnabled) {
    linkDevTasks((yield* CurrentWideEvent)?.requestId, inserted)
    yield* db.onAfterCommit(
      Effect.gen(function* () {
        if (wakeup) {
          return yield* wakeup(inserted.map((row) => row.id))
        }
        // 快速路径最多占用一轮并发；其余意图留给 Worker，避免提交钩子等待多轮网络请求。
        const ids = inserted.slice(0, 4).map((row) => row.id)
        const claimed = yield* claimWorkflowIntents(db, [task.name], ids)
        yield* Effect.forEach(claimed, (row) => deliver(db, hatchet, task, row), {
          concurrency: 4,
          discard: true,
        })
      }),
    )
  }
  return inserted.map((row) => row.subjectId)
})

export function createOutboxDispatchTask(tasks: readonly EffectTaskDescriptor[]) {
  const byName = new Map(tasks.map((task) => [task.name, task]))
  return defineEffectTask({
    name: 'system.outbox.dispatch',
    inputSchema: z.object({}),
    description: '领取到期的工作流意图并补投，过期租约自动恢复',
    onCrons: ['* * * * *'],
    retries: 1,
    executionTimeout: '60s',
    run: () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const hatchet = yield* HatchetService
        let claimed = 0
        let delivered = 0
        if (tasks.length > 0 && hatchet.outboxDeliveryEnabled) {
          const rows = yield* claimWorkflowIntents(db, [...byName.keys()])
          const results = yield* Effect.forEach(
            rows,
            (row) => deliver(db, hatchet, byName.get(row.task_name)!, row),
            { concurrency: 4 },
          )
          claimed = rows.length
          delivered = results.filter(Boolean).length
        }
        const [backlog] = yield* readOutboxBacklog(db)
        const wide = yield* CurrentWideEvent
        wide?.addField('outboxPending', backlog!.pending)
        wide?.addField('outboxOldestAgeMs', backlog!.oldest_ms)
        const pruned = yield* pruneDeliveredIntents(db)
        if (!claimed && !pruned.length && backlog!.pending === 0) {
          wide?.addField('jobIdle', true)
        }
        return { delivered }
      }),
  })
}
