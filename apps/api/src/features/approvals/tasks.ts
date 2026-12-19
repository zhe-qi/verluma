import { Effect } from 'effect'

import { defineEffectTask } from '#infra/hatchet.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'

import { APPROVAL_CHANGED, runTask, signalTask, executeTask } from './ports.ts'
import { executeResult, inspectWaitingNode } from './service.ts'

const EXECUTION_RETRIES = 3

export function createTasks() {
  return [
    defineEffectTask({
      ...runTask,
      outbox: true,
      durable: true,
      retries: 4,
      executionTimeout: '744h',
      description: '持久等待节点表决或截止时刻，回读审批状态并推进',
      run: Effect.fnUntraced(function* (input, ctx) {
        let waiting = yield* inspectWaitingNode(input.instanceId, input.nodeId)
        if (!waiting) {
          return { completed: true }
        }
        const wait = ctx.waitForSignal
        if (!wait) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: '审批等待需要持久任务上下文',
          })
        }
        let since = waiting.since
        while (waiting) {
          const nodeId: string = waiting.nodeId
          const deadline = waiting.deadline
          yield* Effect.tryPromise({
            try: () => wait({ eventKey: APPROVAL_CHANGED, scope: nodeId, since, deadline }),
            catch: (cause) => cause,
          })
          // 唤醒仅是提示。若数据库仍为 active，重新等待，并从本次读库之前开始捕获事件。
          since = (yield* currentInstant).toString()
          waiting = yield* inspectWaitingNode(input.instanceId, nodeId)
        }
        return { completed: true }
      }),
    }),
    defineEffectTask({
      ...signalTask,
      outbox: true,
      description: '提交后发送审批唤醒事件',
      run: Effect.fnUntraced(function* (input, ctx) {
        const push = ctx.pushSignal
        if (!push) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: '审批唤醒需要 Hatchet 事件客户端',
          })
        }
        yield* Effect.tryPromise({
          try: () =>
            push(APPROVAL_CHANGED, input.nodeId, {
              instanceId: input.instanceId,
              nodeId: input.nodeId,
            }),
          catch: (cause) => cause,
        })
        return { sent: true }
      }),
    }),
    defineEffectTask({
      ...executeTask,
      outbox: true,
      retries: EXECUTION_RETRIES,
      description: '按审批实例幂等执行业务结果',
      run: Effect.fnUntraced(function* (input, ctx) {
        yield* executeResult(input.instanceId, ctx.attempt > EXECUTION_RETRIES, input.priorFailures)
        return { completed: true }
      }),
    }),
  ] as const
}
