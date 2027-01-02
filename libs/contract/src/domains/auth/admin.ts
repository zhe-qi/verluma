import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  AuthMeOutputSchema,
  StepUpInputSchema,
  StepUpOutputSchema,
  AuthRevokeOtherSessionsOutputSchema,
  AuthRevokeSessionInputSchema,
  AuthRevokeSessionOutputSchema,
  AuthUserSchema,
  AvatarPresignUploadInputSchema,
  AvatarPresignUploadOutputSchema,
  ChangePasswordInputSchema,
  ChangePasswordOutputSchema,
  ListOnlineSessionsOutputSchema,
  UpdateProfileInputSchema,
} from './schema.ts'

const avatarUploadErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])
const profileUpdateErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION', 'UNPROCESSABLE_ENTITY'])

export const contract = {
  me: adminProcedure('self', { freshIdentity: true, allowDuringAccountSetup: true })
    .meta(
      contractRoute({
        method: 'GET',
        path: '/auth/me',
        summary: '获取当前登录管理员信息、部门、角色与权限列表',
        tags: ['认证'],
      }),
    )
    .output(AuthMeOutputSchema),

  presignAvatarUpload: adminProcedure('self')
    .errors(avatarUploadErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/auth/avatar/presign-upload',
        summary: '申请当前登录用户头像的 S3 直传预签名地址',
        tags: ['认证'],
        successStatus: 201,
      }),
    )
    .input(AvatarPresignUploadInputSchema)
    .output(AvatarPresignUploadOutputSchema),

  updateProfile: audited(
    adminProcedure('self')
      .errors(profileUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/auth/profile',
          summary: '更新当前登录用户的基础资料（姓名、邮箱与头像）',
          tags: ['认证'],
        }),
      )
      .input(UpdateProfileInputSchema)
      .output(AuthUserSchema),
    { resource: 'user' },
  ),

  verifyStepUp: audited(
    adminProcedure('self', { freshIdentity: true })
      .errors(pickOrpcErrors(['STEP_UP_INVALID']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/auth/verify-step-up',
          summary: '复验当前会话身份并签发操作凭证',
          tags: ['认证'],
        }),
      )
      .input(StepUpInputSchema)
      .output(StepUpOutputSchema),
    { resource: 'user' },
  ),

  changePassword: audited(
    adminProcedure('self', { allowDuringAccountSetup: true })
      .errors(pickOrpcErrors(['INVALID_CREDENTIALS', 'CONFLICT']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/auth/change-password',
          summary: '修改当前登录用户密码并按需强制下线其他会话',
          tags: ['认证'],
        }),
      )
      .input(ChangePasswordInputSchema)
      .output(ChangePasswordOutputSchema),
    { resource: 'user' },
  ),

  listSessions: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/auth/sessions',
        summary: '获取当前登录用户的活跃设备会话列表',
        tags: ['认证'],
      }),
    )
    .output(ListOnlineSessionsOutputSchema),

  revokeSession: audited(
    adminProcedure('self')
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/auth/sessions/{id}',
          summary: '下线当前登录用户的指定其他设备会话',
          tags: ['认证'],
        }),
      )
      .input(AuthRevokeSessionInputSchema)
      .output(AuthRevokeSessionOutputSchema),
    { resource: 'user' },
  ),

  revokeOtherSessions: audited(
    adminProcedure('self')
      .meta(
        contractRoute({
          method: 'POST',
          path: '/auth/sessions/revoke-other',
          summary: '下线当前登录用户的全部其他设备会话',
          tags: ['认证'],
        }),
      )
      .output(AuthRevokeOtherSessionsOutputSchema),
    { resource: 'user' },
  ),
}
