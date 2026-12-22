import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { listUsers } from '#features/users/service'
import { AiEnvService } from '#infra/ai-env'
import { AuthzService } from '#infra/authz.layer'
import { semanticMatch } from '#shared/ai-capabilities'
import {
  aiKeywordSchema,
  aiOptionalRecordIdSchema,
  aiPaginationShape,
  aiRecordIdSchema,
  aiRecordStatusSchema,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { defineAiRelation } from '#shared/ai-relation'
import { toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { ListRolesInputSchema } from '@verluma/contract'

import { semanticRolesRepo } from './ai.repo.ts'
import { getRoleById, listRoleMembers, listRoles } from './service.ts'

const memberPermissions = ['role:read', 'user:read'] as const
const missingMemberPermission = Effect.gen(function* () {
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    memberPermissions,
  )
  return memberPermissions.find((permission) => !allowed.includes(permission))
})

const roleMembersSchema = z.strictObject({
  ...aiPaginationShape,
  roleId: aiRecordIdSchema.describe('已核实的角色 ID'),
  mode: z.enum(['runtime', 'management']).describe('runtime 查有效成员，management 查管理绑定'),
})

export const queryRoleMembers = Effect.fn('roles.queryRoleMembers')(function* ({
  roleId,
  mode,
  page,
  pageSize,
}: z.output<typeof roleMembersSchema>) {
  const action = yield* missingMemberPermission
  if (action) {
    return yield* appError('FORBIDDEN', { action })
  }
  const pagination = { page, pageSize, sortBy: 'name', sortOrder: 'asc' } as const
  const result =
    mode === 'runtime'
      ? yield* listUsers({ ...pagination, roleId, status: 'active' })
      : yield* listRoleMembers({ ...pagination, id: roleId })
  return {
    items: result.items.map(({ id, username, status }) => ({ id, username, status })),
    pagination: result.pagination,
  }
})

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
      ...defineAiRelation({
        from: memberPermissions[0],
        to: memberPermissions[1],
        forward: {
          name: 'queryRoleMembers',
          description:
            '按单个角色查询可见成员。运行态仅含启用角色的启用账号，管理态含停用角色或停用账号的绑定，均排除已删除记录。',
          shape: roleMembersSchema.shape,
          currentTurnOnly: true,
          offsetFields: ['id', 'username', 'status'],
          execute: queryRoleMembers,
        },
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
  if (yield* missingMemberPermission) {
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
