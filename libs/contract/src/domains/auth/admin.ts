import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  AuthMeOutputSchema,
  AuthUserSchema,
  AvatarPresignUploadInputSchema,
  AvatarPresignUploadOutputSchema,
  ChangePasswordInputSchema,
  ChangePasswordOutputSchema,
  UpdateAvatarInputSchema,
  UpdateAvatarOutputSchema,
  UpdateProfileInputSchema,
} from './schema.ts'

const avatarUploadErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])
const profileUpdateErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION', 'UNPROCESSABLE_ENTITY'])

export const adminAuthContract = {
  me: adminProcedure('self')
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

  updateAvatar: adminProcedure('self')
    .errors(avatarUploadErrors)
    .meta(
      contractRoute({
        method: 'PATCH',
        path: '/auth/avatar',
        summary: '确认头像直传结果并回写当前用户头像（传 null 恢复默认）',
        tags: ['认证'],
      }),
    )
    .input(UpdateAvatarInputSchema)
    .output(UpdateAvatarOutputSchema),

  updateProfile: audited(
    adminProcedure('self')
      .errors(profileUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/auth/profile',
          summary: '更新当前登录用户的基础资料（姓名与邮箱）',
          tags: ['认证'],
        }),
      )
      .input(UpdateProfileInputSchema)
      .output(AuthUserSchema),
    { resource: 'user' },
  ),

  changePassword: audited(
    adminProcedure('self')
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
}
