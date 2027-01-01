import { Effect } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { resolveSemanticRoleForAi } from '#features/roles/ai'
import {
  aiKeywordSchema,
  aiOptionalRecordIdSchema,
  aiPaginationShape,
  aiRecordIdSchema,
  aiRecordStatusSchema,
  defineReadTool,
  defineWriteTool,
  aiTargetChangedError,
  ambiguousMatchError,
  type AiCapabilityContribution,
} from '#shared/ai/capability-types'
import { resolveSemanticDepartmentForAi } from '#shared/ai/department'
import { updatePreview, type ProposalFormatSpec } from '#shared/ai/write-proposal'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { isPermission } from '@verluma/authz/actions'
import {
  buildOffsetPage,
  ListUsersInputSchema,
  DiagnoseAccessInputSchema,
  DiagnoseAccessOutputSchema,
  RecordStatusSchema,
  UpdateUserInputSchema,
  UserIdInputSchema,
  type Permission,
} from '@verluma/contract'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import {
  diagnoseMenuAccess,
  getUserForAiProposal,
  lockUserStatusForAiApproval,
  listVisibleUserIdsForAiAudit,
} from './ai.service.ts'
import { diagnoseAccess, getUserById, listUsers, updateUser } from './service.ts'

const menuTarget = z.object({ pathname: z.enum(['/system/users', '/system/roles']) })
const menuEvidence = z.object({
  decision: z.enum(['allowed', 'denied', 'unknown']),
  reason: z.string(),
  rowScope: z.string().optional(),
})

const accessEvidence = DiagnoseAccessOutputSchema.pick({ allowed: true, reason: true })
const operations = { read: '查看', update: '编辑基本资料', disable: '停用' } as const
const denial = {
  disabled: '被诊断账号已停用',
  login_required: '被诊断账号尚未完成登录前置要求',
  missing_permission: '缺少当前操作权限',
  out_of_scope: '目标记录超出当前操作的数据范围',
  higher_authority: '目标账号超出可管理的权限层级',
  business_rule: '业务规则禁止该操作',
} as const

const semanticName = z.string().trim().min(1).max(100).optional()
const statusActionLabel = '启用或停用单个用户'
const proposalSpec = {
  fieldLabels: { status: '账号状态' },
  updateNameFields: ['name', 'username'],
} satisfies ProposalFormatSpec

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/users',
        title: '用户管理',
        permission: 'user:read',
        selectionPermission: 'user:write',
        filterVisibleSelectionIds: listVisibleUserIdsForAiAudit,
        search: ['keyword', 'status'],
        observedFilters: hasDepartmentScope ? ['departmentId'] : [],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'diagnoseUserAccess',
        description:
          '核对指定成员对一条用户记录的查看、资料编辑或停用权限。按原问传成员、目标 ID 和操作。系统直接展示判定。',
        shape: DiagnoseAccessInputSchema.shape,
        required: ['user:read', 'role:read', 'user:write'],
        currentTurnOnly: true,
        modelFields: ['allowed', 'reason'],
        finalAnswer(result, args) {
          const request = DiagnoseAccessInputSchema.safeParse(args).data
          const evidence = accessEvidence.safeParse(result).data
          if (!request || !evidence || evidence.allowed !== (evidence.reason === 'allowed')) {
            return '无法核实该成员的操作权限，请重新查询。'
          }
          const operation = operations[request.operation]
          return evidence.reason === 'allowed'
            ? '对指定用户记录，当前允许' + operation + '。本次仅核对权限。'
            : '对指定用户记录，当前不允许' + operation + '。' + denial[evidence.reason] + '。'
        },
        execute: diagnoseAccess,
      }),
      defineReadTool({
        name: 'diagnoseMenuAccess',
        description:
          '核对指定成员对用户管理或角色管理的当前访问权限。工具直接给出已核实的授权、数据范围和待核实项，调用后结束本轮。请直接调用，不预判原因，不推断或排除页面筛选。只读。',
        shape: {
          ...UserIdInputSchema.shape,
          ...menuTarget.shape,
        },
        required: ['user:read', 'role:read'],
        currentTurnOnly: true,
        finalAnswer(result, args) {
          const target = menuTarget.safeParse(args).data
          const check = menuEvidence.safeParse(result).data
          if (!target || !check) {
            return '无法核实该菜单的访问权限，请联系管理员核对。'
          }
          const users = target.pathname === '/system/users'
          const menu = users ? '用户管理' : '角色管理'
          if (check.decision !== 'allowed') {
            return menu + '：' + check.reason + '。'
          }
          const scope = users && check.rowScope ? '数据范围为“' + check.rowScope + '”。' : ''
          const selfOnly = users && check.rowScope?.startsWith('仅本人')
          return (
            '当前授权允许访问' +
            menu +
            '。' +
            scope +
            (selfOnly ? '在此范围内，清空筛选后也看不到其他成员。' : '') +
            (users
              ? '尚未核实实际登录会话、菜单显示和页面筛选条件。'
              : '尚未核实实际登录会话和菜单显示。')
          )
        },
        modelFields: ['decision', 'reason', 'rowScope', 'unverified'],
        execute: ({ id, pathname }) => diagnoseMenuAccess(id, pathname),
      }),
      defineReadTool({
        name: 'getUserDetail',
        description: '按 ID 查询单个用户及已分配角色。仅在需要列表未提供的详情时使用。',
        shape: { id: aiRecordIdSchema },
        required: 'user:read',
        modelFields: [
          'id',
          'name',
          'username',
          'status',
          'departmentId',
          'departmentName',
          'roleIds',
          'roleBindingsHidden',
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
          ...aiPaginationShape,
          keyword: aiKeywordSchema,
          ...(hasDepartmentScope && {
            departmentId: aiOptionalRecordIdSchema.describe('部门 ID'),
            departmentName: semanticName,
            excludeDepartmentName: semanticName,
            excludeDepartmentId: z
              .union([aiRecordIdSchema, z.literal('current')])
              .optional()
              .describe('排除的部门 ID，current 表示当前登录人的部门'),
          }),
          roleCode: z.string().trim().min(1).max(64).optional(),
          roleName: semanticName,
          status: aiRecordStatusSchema,
        },
        required: 'user:read',
        filterPermissions: { roleCode: 'role:read', roleName: 'role:read' },
        cardOnlyFields: ['email'],
        offsetFields: [
          'id',
          'name',
          'username',
          'status',
          'departmentId',
          'departmentName',
          'departmentCode',
          'roleBindingsHidden',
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
              return match(yield* resolveSemanticDepartmentForAi(name))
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
            if (typeof departmentName === 'string' && !departmentId) {
              const resolved = yield* resolveDepartment(departmentName, 'departmentId')
              if (typeof resolved !== 'string') {
                return resolved
              }
              departmentId = resolved
            }
            if (typeof excludeDepartmentName === 'string' && !excluded) {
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
        lockApprovalUsers: lockUserStatusForAiApproval,
        buildProposal: (input, rawArgs, options) =>
          Effect.gen(function* () {
            const user = yield* getUserForAiProposal(input.id)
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
