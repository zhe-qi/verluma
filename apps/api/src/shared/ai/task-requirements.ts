import { z } from 'zod'

import { assessNeeds, type Evidence, type EvidenceFrame, type Need } from '../context-needs.ts'

/** 业务声明人工复核的原文主题。不得把模型建议的检索词、字段或审批结果作为条件。 */
export interface ReviewRequirement {
  query: string
  readings: readonly string[]
  goalVersion: number
}

export const checkedReview = z.strictObject({
  generation: z.string().min(1).max(256),
  proof: z.string().min(1).max(2048),
  binding: z.string().length(64),
})
export type CheckedReview = z.infer<typeof checkedReview>

// 只读适配器也必须绑定原查询和目标版本。缺少 proof 的记录不能进入提交登记。
export const reviewStamp = checkedReview.partial({ proof: true })
export type ReviewStamp = z.infer<typeof reviewStamp>

/** 查账依赖原操作收据和最新业务观察，不能用提交前的资料、模型断言或页面 ID 代替。 */
export function assessCreationReceipt(
  frame: EvidenceFrame,
  evidence: readonly Evidence[],
  prerequisites: readonly Need[] = [],
) {
  return assessNeeds(
    [
      ...prerequisites,
      {
        id: 'createdByActor',
        accepts: ['observation'],
        onGap: 'stop',
        dependsOn: prerequisites.map(({ id }) => id),
      },
      { id: 'operation', accepts: ['receipt'], onGap: 'stop', dependsOn: ['createdByActor'] },
    ],
    evidence,
    frame,
  )
}
