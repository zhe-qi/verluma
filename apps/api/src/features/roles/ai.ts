import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AiEnvService } from '#infra/ai-env'
import { AuthzService } from '#infra/authz.layer'
import { semanticMatch } from '#shared/ai-capabilities'
import { defineReadTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { ListRolesInputSchema, RecordStatusSchema, UuidSchema } from '@verluma/contract'

import { semanticRolesRepo } from './repo.ts'
import { getRoleById, listRoles } from './service.ts'

const pagination = {
  page: z.int().min(1).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}
const keyword = z.string().trim().max(100).optional().describe('搜索关键词')
const status = RecordStatusSchema.optional().describe('启用或停用状态')
const id = UuidSchema.describe('记录 ID')
const optionalId = id.optional()

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/roles', title: '角色权限', permission: 'role:read' }],
    readTools: [
      defineReadTool({
        name: 'queryRoles',
        description: '查询角色及数据范围，传 ID 时查询详情',
        shape: {
          ...pagination,
          id: optionalId,
          keyword,
          status,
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
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    ['user:read', 'role:read'],
  )
  if (!allowed.includes('role:read') && !allowed.includes('user:read')) {
    return { kind: 'not_found' } as const
  }
  const rows = yield* semanticRolesRepo(
    term,
    resolveDataScope(actor),
    allowed.includes('role:read'),
  )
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
