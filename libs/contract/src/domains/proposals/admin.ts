import { z } from 'zod'

import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ProposalLookupSchema,
  ProposalDecisionSchema,
  ProposalCardSchema,
  ProposalListSchema,
  ProposalPageSchema,
} from './schema.ts'

// 两入口的授权组合不同，服务按持久化来源、业务类型及参与人复核。
const procedure = adminProcedure('self').errors(
  pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']),
)
export const contract = {
  capabilities: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/proposals/capabilities',
        summary: '查询本人受控操作收件箱入口',
        tags: ['受控操作'],
      }),
    )
    .input(z.strictObject({}))
    .output(z.strictObject({ inbox: z.boolean() })),
  list: procedure
    .meta(
      contractRoute({
        method: 'POST',
        path: '/proposals/list',
        summary: '查看本人发起或获指派的操作编号',
        tags: ['受控操作'],
      }),
    )
    .input(ProposalPageSchema)
    .output(ProposalListSchema),
  get: procedure
    .meta(
      contractRoute({
        method: 'POST',
        path: '/proposals/get',
        summary: '核对变更与执行回执',
        tags: ['受控操作'],
      }),
    )
    .input(ProposalLookupSchema)
    .output(ProposalCardSchema),
  decide: procedure
    .meta(
      contractRoute({
        method: 'POST',
        path: '/proposals/decide',
        summary: '决定指定版本的变更',
        tags: ['受控操作'],
      }),
    )
    .input(ProposalDecisionSchema)
    .output(ProposalCardSchema),
}
