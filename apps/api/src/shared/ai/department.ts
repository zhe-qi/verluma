import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AiEnvService } from '#infra/ai/env'
import { semanticMatch } from '#shared/ai/capabilities'
import { appError } from '#shared/errors'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'

const semanticKeyword = z.string().trim().min(1).max(100)

export const resolveSemanticDepartmentForAi = Effect.fn('ai.resolveSemanticDepartment')(function* (
  keyword: string,
) {
  const parsed = semanticKeyword.safeParse(keyword)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
  }
  const term = parsed.data
  if (!scopeStrategy) {
    return { kind: 'not_found' } as const
  }
  const rows = yield* scopeStrategy.findVisibleDepartmentCandidates(term)
  const env = yield* Effect.serviceOption(AiEnvService)
  if (Option.isNone(env)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '缺少 AI 外发策略配置' })
  }
  const result = semanticMatch(
    rows,
    (row) => row.name === term || row.code === term,
    new Set(env.value.aiRedactFields),
  )
  return match(result)
    .with({ kind: 'resolved' }, ({ row }) => ({ kind: 'resolved', department: row }) as const)
    .with({ kind: 'not_found' }, { kind: 'ambiguous' }, (value) => value)
    .exhaustive()
})
