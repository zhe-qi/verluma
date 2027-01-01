import { Effect } from 'effect'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai/capability-types'
import { AiTurnBudget, createTurnBudget } from '#shared/ai/turn-budget'
import { globalTask } from '#shared/context-engine/assembly'

import {
  documentAnswer,
  documentFallback,
  documentShape,
  prepareDocuments,
  renderDocumentAnswer,
  type DocumentGoal,
} from './ai.logic.ts'
import { assess, readerCatalog } from './service.ts'

export const queryDocuments = Effect.fnUntraced(function* (goal: DocumentGoal) {
  const turn = yield* AiTurnBudget
  const prepared = prepareDocuments(goal, turn?.intent)
  if ('failure' in prepared) {
    const failure = prepared.failure
    if ('retryable' in failure && failure.retryable && turn) {
      return {
        kind: 'recoverable_error',
        error: {
          code: 'INVALID_INPUT',
          message: renderDocumentAnswer(failure),
          hint: '仅用原问中的词和范围，去掉不能核实的附加参数。',
          retryable: true,
        },
      }
    }
    return failure
  }
  const { request } = prepared
  const budget = turn?.budget ?? createTurnBudget(15_000, 1)
  const global = globalTask(request.task)
  let cursor: string | undefined
  let previousGeneration: string | undefined
  let processed = 0
  let visible: number | undefined
  let progress: ReturnType<typeof documentAnswer> | undefined
  // 只在同一请求、代次和清单内续批。累计结果来自引擎重读，不拼接两次查询的行。
  for (let batch = 0; batch < 3; batch++) {
    const lease = budget.reserve(global)
    if (!lease) {
      return progress ?? documentFallback(request.query, 'budget')
    }
    const packet = yield* assess({
      ...request,
      cursor,
      previousGeneration,
      budget: lease.budget,
    }).pipe(
      Effect.catch((error) =>
        error.code === 'UNPROCESSABLE_ENTITY' ? Effect.succeed(null) : Effect.fail(error),
      ),
    )
    if (!packet) {
      return documentFallback(request.query, 'unavailable')
    }
    lease.settle(packet.meter)
    if (
      previousGeneration &&
      (previousGeneration !== packet.generation ||
        visible !== packet.inventory?.visible ||
        !packet.inventory ||
        packet.inventory.processed <= processed)
    ) {
      return documentFallback(request.query, 'unavailable', true)
    }
    if (
      !global ||
      packet.next !== 'continueBatch' ||
      !packet.continuation ||
      !packet.inventory ||
      packet.inventory.processed <= processed ||
      packet.continuation === cursor ||
      batch === 2 ||
      !budget.remainingMs()
    ) {
      return documentAnswer(request, packet, goal)
    }
    progress = documentAnswer(request, packet, goal)
    previousGeneration = packet.generation
    visible = packet.inventory.visible
    processed = packet.inventory.processed
    cursor = packet.continuation
  }
  return progress ?? documentFallback(request.query, 'budget')
})

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    readTools: [
      defineReadTool({
        name: 'queryDocuments',
        description:
          '按原问查已发布资料。purpose 表示任务，topic 和 aspects 取自原文。主题总结用 find、summary、relevant，只有明确全量才用 coverage=all。个人资格或某次任务结果另查业务。普通数学和通用教程无需调用。',
        required: 'context:read',
        currentTurnOnly: true,
        shape: documentShape,
        modelFields: ['status', 'personal', 'hint', 'retryable'],
        finalAnswer: renderDocumentAnswer,
        execute: queryDocuments,
      }),
      defineReadTool({
        name: 'browseDocuments',
        description: '浏览当前可读的已发布资料目录。',
        required: 'context:read',
        currentTurnOnly: true,
        shape: {},
        modelFields: [],
        // 标题不进聊天记录或模型。浏览器仅持有本页短期凭据，交付时复读。
        execute: () =>
          readerCatalog().pipe(
            Effect.map(({ cursor, items }) => ({
              catalog: cursor,
              empty: items.length === 0,
            })),
          ),
      }),
    ],
  }
}
