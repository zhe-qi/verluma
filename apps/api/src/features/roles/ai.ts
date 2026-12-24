import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AiEnvService } from '#infra/ai-env'
import { semanticMatch } from '#shared/ai-capabilities'
import {
  aiKeywordSchema,
  aiOptionalRecordIdSchema,
  aiPaginationShape,
  aiRecordStatusSchema,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { appError } from '#shared/errors'
import { ListRolesInputSchema } from '@verluma/contract'

import { missingMemberPermission } from './agent.ts'
import { semanticRolesRepo } from './ai.repo.ts'
import { getRoleById, listRoles } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/roles',
        title: '角色权限',
        permission: 'role:read',
        search: ['keyword'],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'queryRoles',
        description: '查询角色及数据范围，传 ID 时查询详情',
        shape: {
          ...aiPaginationShape,
          id: aiOptionalRecordIdSchema,
          keyword: aiKeywordSchema,
          status: aiRecordStatusSchema,
        },
        required: 'role:read',
        modelFields: ['id', 'code', 'name', 'dataScope', 'status', 'permissions'],
        execute: ({ id, ...input }) =>
          id ? getRoleById(id) : listRoles(ListRolesInputSchema.parse(input)),
      }),
    ],
  }
}

const semanticKeyword = z.string().trim().min(1).max(100)

export const resolveSemanticRoleForAi = Effect.fn('ai.resolveSemanticRole')(function* (input: {
  roleCode?: string
  roleName?: string
}) {
  const parsed = z
    .object({ roleCode: semanticKeyword.optional(), roleName: semanticKeyword.optional() })
    .refine((v) => Boolean(v.roleName || v.roleCode))
    .safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
  }
  const term = parsed.data
  if (yield* missingMemberPermission()) {
    return { kind: 'not_found' } as const
  }
  const rows = yield* semanticRolesRepo(term)
  const env = yield* Effect.serviceOption(AiEnvService)
  if (Option.isNone(env)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '缺少 AI 外发策略配置' })
  }
  const result = semanticMatch(
    rows,
    (row) => row.code === term.roleCode || row.name === term.roleName,
    new Set(env.value.aiRedactFields),
  )
  return match(result)
    .with({ kind: 'resolved' }, ({ row }) => ({ kind: 'resolved', role: row }) as const)
    .with({ kind: 'not_found' }, { kind: 'ambiguous' }, (value) => value)
    .exhaustive()
})
