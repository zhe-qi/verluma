import { Context, type Effect } from 'effect'

import type { AppError } from './errors.ts'
import type { CurrentActor } from './request-context.ts'

/** 步骤需要资料时主动复查。只汇报资料状态，业务资格和写入权限由业务服务独立判断。 */
export const StepContextProvider = Context.Reference<
  | {
      check: (input: {
        query: string
        /** 由服务端指定本次人工复核需同时定位的原文主题。不能由模型删改。 */
        readings?: readonly string[]
        previousGeneration?: string
        budgetMs: number
        limits?: { rounds: number; candidates: number; maxBytes: number }
        account?: (meter: { rounds: number; candidates: number; bytes: number }) => void
      }) => Effect.Effect<
        {
          state:
            | 'evidence'
            | 'partial'
            | 'refuted'
            | 'conflict'
            | 'unknown'
            | 'stale'
            | 'unavailable'
          generation?: string
          /** 服务端保存的核验凭据。只含摘要与有效期，不能交给模型或客户端充当授权。 */
          proof?: string
          /** 仅当轮供本人打开原文。不得写入任务状态、日志、模型输入或回放历史。 */
          ref?: string
          /** 同一轮要求核对的完整定位集合，首条须与单条兼容字段一致。 */
          refs?: readonly string[]
        },
        AppError,
        CurrentActor
      >
    }
  | undefined
>('@verluma/api/StepContextProvider', { defaultValue: () => undefined })
