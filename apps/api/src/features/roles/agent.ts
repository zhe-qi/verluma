import { Effect } from 'effect'
import { z } from 'zod'

import { listUsers } from '#features/users/service'
import { AuthzService } from '#infra/authz.layer'
import { defineAgentList } from '#shared/agent-query'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { type Permission, RoleMemberSchema, UuidSchema } from '@verluma/contract'

import { listRoleMembers } from './service.ts'

function* missingMemberPermission(): Effect.fn.Return<
  Permission | undefined,
  never,
  AuthzService | CurrentActor
> {
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    agentQuery.required,
  )
  return agentQuery.required.find((permission) => !allowed.includes(permission))
}

const fields = RoleMemberSchema.shape

export const agentQuery = defineAgentList({
  name: 'queryRoleMembers',
  description:
    '按单个角色查询可见成员。运行态仅含启用角色的启用账号，管理态含停用角色或停用账号的绑定，均排除已删除记录。',
  required: ['role:read', 'user:read'],
  external: true,
  resource: 'role',
  currentTurnOnly: true,
  shape: {
    roleId: UuidSchema.describe('已核实的角色 ID'),
    mode: z.enum(['runtime', 'management']).describe('runtime 查有效成员，management 查管理绑定'),
  },
  output: { id: fields.id, status: fields.status },
  embeddedOnly: { username: fields.username },
  execute: Effect.fn('roles.queryRoleMembers')(function* ({ roleId, mode, page, pageSize }) {
    const action = yield* missingMemberPermission()
    if (action) {
      return yield* appError('FORBIDDEN', { action })
    }
    const pagination = { page, pageSize, sortBy: 'name', sortOrder: 'asc' } as const
    return mode === 'runtime'
      ? yield* listUsers({ ...pagination, roleId, status: 'active' })
      : yield* listRoleMembers({ ...pagination, id: roleId })
  }),
})
// module:ai
export { missingMemberPermission }
// endmodule
