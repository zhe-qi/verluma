import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  AdminUserSchema,
  AssignUserRolesInputSchema,
  BatchRemoveUsersInputSchema,
  BatchRemoveUsersOutputSchema,
  BatchUserStatusInputSchema,
  BatchUserStatusOutputSchema,
  CreateUserInputSchema,
  ListUsersInputSchema,
  ListUsersOutputSchema,
  ResetUserPasswordInputSchema,
  ResetUserPasswordOutputSchema,
  UpdateUserInputSchema,
  UserIdInputSchema,
} from './schema.ts'

const userWriteErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION', 'UNPROCESSABLE_ENTITY'])
const userRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE', 'IMMUTABLE_RESOURCE'])

export const adminUsersContract = {
  list: adminProcedure('user:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/users',
        summary: '分页查询用户列表（受部门数据权限范围约束）',
        tags: ['用户管理'],
      }),
    )
    .input(ListUsersInputSchema)
    .output(ListUsersOutputSchema),

  getById: adminProcedure('user:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/users/{id}',
        summary: '按 ID 获取用户详情',
        tags: ['用户管理'],
      }),
    )
    .input(UserIdInputSchema)
    .output(AdminUserSchema),

  create: audited(
    adminProcedure('user:write')
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users',
          summary: '新增后台用户并分配所属部门与角色',
          tags: ['用户管理'],
          successStatus: 201,
        }),
      )
      .input(CreateUserInputSchema)
      .output(AdminUserSchema),
  ),

  update: audited(
    adminProcedure('user:write')
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/users/{id}',
          summary: '局部更新用户信息与启停状态',
          tags: ['用户管理'],
        }),
      )
      .input(UpdateUserInputSchema)
      .output(AdminUserSchema),
  ),

  assignRoles: audited(
    adminProcedure('user:write')
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'PUT',
          path: '/users/{id}/roles',
          summary: '覆盖分配用户角色并触发 Cedar 缓存版本失效',
          tags: ['用户管理'],
        }),
      )
      .input(AssignUserRolesInputSchema)
      .output(AdminUserSchema),
  ),

  remove: audited(
    adminProcedure('user:write')
      .errors(userRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/users/{id}',
          summary: '软删除用户并撤销其登录会话',
          tags: ['用户管理'],
        }),
      )
      .input(UserIdInputSchema)
      .output(DeleteResultSchema),
  ),

  resetPassword: audited(
    adminProcedure('user:write')
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users/{id}/reset-password',
          summary: '管理员重置用户密码并按需强制其首次登录修改密码',
          tags: ['用户管理'],
        }),
      )
      .input(ResetUserPasswordInputSchema)
      .output(ResetUserPasswordOutputSchema),
  ),

  batchStatus: audited(
    adminProcedure('user:write')
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users/batch-status',
          summary: '批量启用或禁用用户',
          tags: ['用户管理'],
        }),
      )
      .input(BatchUserStatusInputSchema)
      .output(BatchUserStatusOutputSchema),
  ),

  batchRemove: audited(
    adminProcedure('user:write')
      .errors(userRemoveErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users/batch-remove',
          summary: '批量软删除用户并撤销其登录会话',
          tags: ['用户管理'],
        }),
      )
      .input(BatchRemoveUsersInputSchema)
      .output(BatchRemoveUsersOutputSchema),
    { action: 'user:batch-delete' },
  ),
}
