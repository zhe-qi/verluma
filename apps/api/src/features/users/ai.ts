import { Effect } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { resolveSemanticRoleForAi } from '#features/roles/service'
import {
  defineReadTool,
  defineWriteTool,
  aiTargetChangedError,
  ambiguousMatchError,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { updatePreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { isPermission } from '@verluma/authz/actions'
import {
  buildOffsetPage,
  ListUsersInputSchema,
  RecordStatusSchema,
  UpdateUserInputSchema,
  UserIdInputSchema,
  UuidSchema,
  type Permission,
} from '@verluma/contract'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import {
  getUserById,
  getUserForAiProposal,
  listUsers,
  listVisibleUserIdsForAiAudit,
  updateUser,
} from './service.ts'

const pagination = {
  page: z.int().min(1).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}
const keyword = z.string().trim().max(100).optional().describe('搜索关键词')
const status = RecordStatusSchema.optional().describe('启用或停用状态')
const id = UuidSchema.describe('记录 ID')
const optionalId = id.optional()
const semanticName = z.string().trim().min(1).max(100).optional()
const statusActionLabel = '启用或停用单个用户'
const proposalSpec = {
  fieldLabels: { status: '账号状态' },
  updateNameFields: ['name', 'username'],
} satisfies ProposalFormatSpec

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/users', title: '用户管理', permission: 'user:read' }],
    readTools: [
      defineReadTool({
        name: 'getUserDetail',
        description: '按 ID 查询单个用户及已分配角色。仅在需要列表未提供的详情时使用。',
        shape: { id },
        required: 'user:read',
        modelFields: [
          'id',
          'name',
          'username',
          'status',
          'departmentId',
          'departmentName',
          'roleIds',
          'roleCodes',
          'isSuperAdmin',
          'twoFactorEnabled',
        ],
        execute: ({ id }) => getUserById(id),
      }),
      defineReadTool({
        name: 'queryUsers',
        description:
          '分页查询用户。「其他部门」未指定参照时用 excludeDepartmentId=current，无需先查部门树或页面。指定部门可用名称或 ID，角色可用编码或名称。返回 department_required 时询问要排除哪个部门。总数为 0 时说明当前权限范围内没有符合条件的用户。查前 N 条设 pageSize=N（最多 50），姓名和用户名由卡片展示，无需查详情。',
        shape: {
          ...pagination,
          keyword,
          departmentId: optionalId.describe('部门 ID'),
          departmentName: semanticName,
          excludeDepartmentName: semanticName,
          roleCode: z.string().trim().min(1).max(64).optional(),
          roleName: semanticName,
          excludeDepartmentId: z
            .union([id, z.literal('current')])
            .optional()
            .describe('排除的部门 ID，current 表示当前登录人的部门'),
          status,
        },
        required: 'user:read',
        modelFields: [
          'id',
          'name',
          'username',
          'status',
          'departmentId',
          'departmentName',
          'departmentCode',
          'roleCodes',
        ],
        failureReadPermissions(input) {
          const permissions: Permission[] = []
          if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
            if ('departmentName' in input || 'excludeDepartmentName' in input) {
              const permission: string = 'department:read'
              if (isPermission(permission)) {
                permissions.push(permission)
              }
            }
            if ('roleCode' in input || 'roleName' in input) {
              permissions.push('role:read')
            }
          }
          return permissions
        },
        execute: (filters) =>
          Effect.gen(function* () {
            const {
              departmentId: includedId,
              excludeDepartmentId,
              departmentName,
              excludeDepartmentName,
              roleCode,
              roleName,
              ...input
            } = filters
            const actor = yield* CurrentActor
            let departmentId = includedId
            let excluded =
              excludeDepartmentId === 'current' ? actor.departmentId : excludeDepartmentId
            if (excluded === null) {
              return { status: 'department_required' }
            }
            const empty = () =>
              buildOffsetPage({ items: [], total: 0, page: input.page, pageSize: input.pageSize })
            const resolveDepartment = Effect.fnUntraced(function* (
              name: string,
              field: 'departmentId' | 'excludeDepartmentId',
            ) {
              return match(
                yield* (
                  scopeStrategy?.resolveDepartmentName(name) ??
                  Effect.succeed({ kind: 'not_found' } as const)
                ),
              )
                .with({ kind: 'not_found' }, empty)
                .with({ kind: 'resolved' }, ({ department }) => department.id)
                .with({ kind: 'ambiguous' }, ({ candidates }) =>
                  ambiguousMatchError(
                    '匹配到多个部门，请根据候选项指定明确部门 ID',
                    `请使用候选中的部门 ID 设置 ${field} 后重新查询`,
                    candidates,
                  ),
                )
                .exhaustive()
            })
            if (departmentName && !departmentId) {
              const resolved = yield* resolveDepartment(departmentName, 'departmentId')
              if (typeof resolved !== 'string') {
                return resolved
              }
              departmentId = resolved
            }
            if (excludeDepartmentName && !excluded) {
              const resolved = yield* resolveDepartment(
                excludeDepartmentName,
                'excludeDepartmentId',
              )
              if (typeof resolved !== 'string') {
                return resolved
              }
              excluded = resolved
            }
            let roleId: string | undefined
            if (roleCode || roleName) {
              const resolved = match(yield* resolveSemanticRoleForAi({ roleCode, roleName }))
                .with({ kind: 'not_found' }, empty)
                .with({ kind: 'resolved' }, ({ role }) => role.id)
                .with({ kind: 'ambiguous' }, ({ candidates }) =>
                  ambiguousMatchError(
                    '匹配到多个角色，请指定明确角色',
                    '请使用候选中的角色编码重新查询',
                    candidates,
                  ),
                )
                .exhaustive()
              if (typeof resolved !== 'string') {
                return resolved
              }
              roleId = resolved
            }
            return yield* listUsers(
              ListUsersInputSchema.parse({
                ...input,
                departmentId,
                excludeDepartmentId: excluded,
                roleId,
              }),
            )
          }),
      }),
    ],
    writeTools: [
      defineWriteTool({
        name: 'setUserStatus',
        description: statusActionLabel,
        permission: 'user:write',
        readPermission: 'user:read',
        schema: z
          .strictObject({ ...UserIdInputSchema.shape, status: RecordStatusSchema })
          .refine((input) => UpdateUserInputSchema.safeParse(input).success),
        proposalSpec,
        buildProposal: (input, rawArgs, options) =>
          Effect.gen(function* () {
            const user = yield* getUserForAiProposal(input.id, options.lock)
            if (!user) {
              return yield* options.lock
                ? aiTargetChangedError()
                : appError('NOT_FOUND', { resource: '用户' })
            }
            return updatePreview(
              statusActionLabel,
              {
                resourceType: 'user',
                resourceId: input.id,
                names: { name: user.name, username: user.username },
                expectedUpdatedAt: user.updatedAt,
                expectedValues: { status: user.status },
              },
              rawArgs,
              options.redactFields,
              proposalSpec,
            )
          }),
        execute: (input) => updateUser(input),
        filterVisibleAuditTargetIds: (resourceIds, scope) =>
          listVisibleUserIdsForAiAudit(resourceIds, scope),
      }),
    ],
  }
}
