import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import { ListOnlineSessionsOutputSchema } from '../auth/schema.ts'
import {
  AdminUserSchema,
  UserWriteResultSchema,
  AssignUserRolesInputSchema,
  BatchRemoveUsersInputSchema,
  BatchRemoveUsersOutputSchema,
  BatchUserStatusInputSchema,
  BatchUserStatusOutputSchema,
  CreateUserInputSchema,
  DiagnoseAccessInputSchema,
  DiagnoseAccessOutputSchema,
  ListUsersInputSchema,
  ListUsersOutputSchema,
  ResetUserPasswordInputSchema,
  ResetUserPasswordOutputSchema,
  RevokeAllUserSessionsOutputSchema,
  RevokeUserSessionOutputSchema,
  UpdateUserInputSchema,
  UserIdInputSchema,
  UserSessionIdInputSchema,
} from './schema.ts'

const userWriteErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION', 'UNPROCESSABLE_ENTITY'])
const userRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE', 'IMMUTABLE_RESOURCE'])

export const contract = {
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

  diagnoseAccess: adminProcedure('user:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/users/{id}/access-diagnosis',
        summary: '诊断指定用户对目标用户记录的操作权限（另需用户写权限和角色读权限）',
        tags: ['用户管理'],
      }),
    )
    .input(DiagnoseAccessInputSchema)
    .output(DiagnoseAccessOutputSchema),

  create: audited(
    adminProcedure('user:write', { stepUp: 'required' })
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users',
          summary: '新增后台用户并分配主部门、兼职与角色',
          tags: ['用户管理'],
          successStatus: 201,
        }),
      )
      .input(CreateUserInputSchema)
      .output(UserWriteResultSchema),
  ),

  update: audited(
    adminProcedure('user:write')
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/users/{id}',
          summary: '局部更新用户信息、任职与启停状态',
          tags: ['用户管理'],
        }),
      )
      .input(UpdateUserInputSchema)
      .output(UserWriteResultSchema),
  ),

  assignRoles: audited(
    adminProcedure('user:write', { stepUp: 'required' })
      .errors(userWriteErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/users/{id}/roles',
          summary: '按适用部门增删手动角色，保留其他授权来源并失效权限缓存',
          tags: ['用户管理'],
        }),
      )
      .input(AssignUserRolesInputSchema)
      .output(UserWriteResultSchema),
  ),

  remove: audited(
    adminProcedure('user:write', { stepUp: 'always' })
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
    adminProcedure('user:write', { stepUp: 'always' })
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
    adminProcedure('user:write', { stepUp: 'always' })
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

  listSessions: adminProcedure('user:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/users/{id}/sessions',
        summary: '查询指定用户的活跃在线设备列表',
        tags: ['用户管理'],
      }),
    )
    .input(UserIdInputSchema)
    .output(ListOnlineSessionsOutputSchema),

  revokeSession: audited(
    adminProcedure('user:write')
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/users/{id}/sessions/{sessionId}',
          summary: '强制踢出指定用户的在线会话并记录安全日志',
          tags: ['用户管理'],
        }),
      )
      .input(UserSessionIdInputSchema)
      .output(RevokeUserSessionOutputSchema),
  ),

  revokeAllSessions: audited(
    adminProcedure('user:write')
      .meta(
        contractRoute({
          method: 'POST',
          path: '/users/{id}/sessions/revoke-all',
          summary: '强制下线指定用户的全部在线会话并记录安全日志',
          tags: ['用户管理'],
        }),
      )
      .input(UserIdInputSchema)
      .output(RevokeAllUserSessionsOutputSchema),
  ),
}
