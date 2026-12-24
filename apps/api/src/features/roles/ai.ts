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
  projectModelFields,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { appError } from '#shared/errors'
import { ListRolesInputSchema, type Role } from '@verluma/contract'

import { missingMemberPermission } from './agent.ts'
import { semanticRolesRepo } from './ai.repo.ts'
import { getRoleById, listRoles } from './service.ts'

const roleFields = [
  'id',
  'code',
  'name',
  'dataScope',
  'status',
  'permissions',
  'scopeOverrides',
] as const

function summarizeRole(role: Role) {
  return {
    ...role,
    scopeOverrides: role.scopeOverrides.map(({ permission, dataScope }) => ({
      permission,
      dataScope,
    })),
  }
}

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
        description:
          '查询角色及数据范围，传 ID 时查询详情。dataScope 为默认范围，scopeOverrides 仅替换对应操作的范围，不含自定义部门明细。',
        shape: {
          ...aiPaginationShape,
          id: aiOptionalRecordIdSchema,
          keyword: aiKeywordSchema,
          status: aiRecordStatusSchema,
        },
        required: 'role:read',
        offsetFields: roleFields,
        projectForModel(value, fields) {
          // 旧快照也按当前投影裁剪，隐藏权限点时同步移除覆盖里的权限标识。
          const hidden = new Set(fields).add('customDepartmentIds')
          if (fields.has('permissions')) {
            hidden.add('scopeOverrides')
          }
          return projectModelFields(value, roleFields, hidden)
        },
        execute: ({ id, ...input }) =>
          id
            ? getRoleById(id).pipe(Effect.map(summarizeRole))
            : listRoles(ListRolesInputSchema.parse(input)).pipe(
                Effect.map((page) => ({ ...page, items: page.items.map(summarizeRole) })),
              ),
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
