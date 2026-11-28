import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { appError, type AppError } from '#shared/errors'

import { evaluateTemplateTransition, type TemplateRecord, type TemplateStatus } from './logic.ts'

/**
 * 黄金样板业务编排（`service.ts`）：
 * 统一使用 `Effect.fn("name")` 线性编排 + `ts-pattern` 穷尽收口核心 DU，预期业务错误一律走 `ERROR_CATALOG`。
 */
export const transitionTemplateRecord = Effect.fn('transitionTemplateRecord')(function* (
  record: TemplateRecord,
  nextStatus: TemplateStatus,
): Effect.fn.Return<TemplateRecord, AppError> {
  const decision = evaluateTemplateTransition(record, nextStatus)
  return yield* match(decision)
    .with({ kind: 'allowed' }, ({ next }) => Effect.succeed(next))
    .with({ kind: 'empty_code' }, () =>
      appError('BAD_REQUEST', undefined, { message: '样板编码不能为空' }),
    )
    .with({ kind: 'invalid_transition' }, ({ from, to }) =>
      appError('STATE_TRANSITION_CONFLICT', {
        resource: '样板记录',
        from,
        to,
      }),
    )
    .exhaustive()
})
