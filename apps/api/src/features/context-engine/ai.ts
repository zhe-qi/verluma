import { Effect } from 'effect'
import { z } from 'zod'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai/capability-types'
import { AiTurnBudget, createTurnBudget } from '#shared/ai/turn-budget'
import { globalTask } from '#shared/context-engine/assembly'
import { ContextAssessmentInputSchema } from '@verluma/contract'

import {
  documentAnswer,
  documentRequest,
  explanations,
  guidance,
  type DocumentGoal,
} from './ai.logic.ts'
import { assess } from './service.ts'

const outcome = z.object({
  status: z.enum([
    'review',
    'partial',
    'excerpts',
    'insufficient',
    'conflict',
    'unavailable',
    'budget',
  ]),
  hint: z
    .enum(['clarify', 'changed', 'disputed', 'pending', 'business', 'scan', 'incomplete', 'batch'])
    .optional(),
})
const shape = ContextAssessmentInputSchema.shape
const basic = { query: shape.query, task: shape.task.optional(), aspects: shape.aspects }
const paused = { status: 'budget', personal: 'notChecked', sources: [] }

export const queryDocuments = Effect.fnUntraced(
  function* (goal: DocumentGoal) {
    const turn = yield* AiTurnBudget
    const request = documentRequest(goal, turn?.intent)
    if (!request) {
      return { ...paused, status: 'insufficient', hint: 'clarify' }
    }
    const budget = turn?.budget ?? createTurnBudget(15_000, 1)
    const global = globalTask(request.task)
    let cursor: string | undefined
    let previousGeneration: string | undefined
    let processed = 0
    let visible: number | undefined
    // 只在同一请求、代次和清单内续批。累计结果来自引擎重读，不拼接两次查询的行。
    for (let batch = 0; batch < 3; batch++) {
      const lease = budget.reserve(global)
      if (!lease) {
        return paused
      }
      const packet = yield* assess({ ...request, cursor, previousGeneration, budget: lease.budget })
      lease.settle(packet.meter)
      if (
        previousGeneration &&
        (previousGeneration !== packet.generation ||
          visible !== packet.inventory?.visible ||
          !packet.inventory ||
          packet.inventory.processed <= processed)
      ) {
        return { ...paused, status: 'unavailable', hint: 'changed' }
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
        return documentAnswer(request, packet)
      }
      previousGeneration = packet.generation
      visible = packet.inventory.visible
      processed = packet.inventory.processed
      cursor = packet.continuation
    }
    return paused
  },
  Effect.catch((error) =>
    error.code === 'UNPROCESSABLE_ENTITY'
      ? Effect.succeed({ ...paused, status: 'unavailable' })
      : Effect.fail(error),
  ),
)

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    readTools: [
      defineReadTool({
        name: 'queryDocuments',
        description:
          '查询已发布资料，保留完整原问和限定。多项可补 aspects。系统展示引用并另核业务状态，资料不授权。',
        required: 'context:read',
        currentTurnOnly: true,
        shape: basic,
        modelFields: ['status', 'personal', 'hint'],
        finalAnswer(result) {
          const answer = outcome.safeParse(result).data
          const hint = answer?.hint
          return (
            (hint ? guidance[hint] : explanations[answer?.status ?? 'unavailable']) +
            (hint === 'business' ? '' : ' 仅凭文档，个人权限、数据范围和业务状态尚未核验。')
          )
        },
        execute: queryDocuments,
      }),
    ],
  }
}
