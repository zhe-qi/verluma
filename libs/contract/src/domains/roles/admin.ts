import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  AssignRoleMembersOutputSchema,
  CreateRoleInputSchema,
  ListRoleMembersInputSchema,
  ListRoleMembersOutputSchema,
  ListRolesInputSchema,
  ListRolesOutputSchema,
  RemoveRoleMembersOutputSchema,
  RoleIdInputSchema,
  RoleMemberIdsInputSchema,
  RoleSchema,
  UpdateRoleInputSchema,
} from './schema.ts'

const roleWriteErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION', 'UNPROCESSABLE_ENTITY'])

/** 删除角色时可能命中「系统内置不可删」或「仍有关联用户引用」 */
const roleRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE', 'IMMUTABLE_RESOURCE'])

export const contract = {
  list: adminProcedure('role:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/roles',
        summary: '分页查询角色与权限配置列表',
        tags: ['角色权限'],
      }),
    )
    .input(ListRolesInputSchema)
    .output(ListRolesOutputSchema),

  getById: adminProcedure('role:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/roles/{id}',
        summary: '按 ID 获取角色详情',
        tags: ['角色权限'],
      }),
    )
    .input(RoleIdInputSchema)
    .output(RoleSchema),

  create: audited(
    adminProcedure('role:write', { stepUp: 'required' })
      .errors(roleWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/roles',
          summary: '新增角色并配置权限点与数据范围',
          tags: ['角色权限'],
          successStatus: 201,
        }),
      )
      .input(CreateRoleInputSchema)
      .output(RoleSchema),
  ),

  update: audited(
    adminProcedure('role:write', { stepUp: 'required' })
      .errors({ ...roleWriteErrors, ...pickOrpcErrors(['IMMUTABLE_RESOURCE']) })
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/roles/{id}',
          summary: '局部更新角色配置，系统内置角色仅允许超级管理员修改名称与说明',
          tags: ['角色权限'],
        }),
      )
      .input(UpdateRoleInputSchema)
      .output(RoleSchema),
  ),

  remove: audited(
    adminProcedure('role:write', { stepUp: 'always' })
      .errors(roleRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/roles/{id}',
          summary: '删除非系统内置角色',
          tags: ['角色权限'],
        }),
      )
      .input(RoleIdInputSchema)
      .output(DeleteResultSchema),
  ),

  listMembers: adminProcedure('role:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/roles/{id}/members',
        summary: '分页查询角色已分配成员列表',
        tags: ['角色权限'],
      }),
    )
    .input(ListRoleMembersInputSchema)
    .output(ListRoleMembersOutputSchema),

  assignMembers: audited(
    adminProcedure('role:write', { stepUp: 'required' })
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/roles/{id}/members',
          summary: '向角色增量分配用户成员',
          tags: ['角色权限'],
        }),
      )
      .input(RoleMemberIdsInputSchema)
      .output(AssignRoleMembersOutputSchema),
  ),

  removeMembers: audited(
    adminProcedure('role:write', { stepUp: 'required' })
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/roles/{id}/members/remove',
          summary: '从角色中移除指定用户成员',
          tags: ['角色权限'],
        }),
      )
      .input(RoleMemberIdsInputSchema)
      .output(RemoveRoleMembersOutputSchema),
  ),
}
