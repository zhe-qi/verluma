import { Effect } from 'effect'

import { appError } from '#shared/errors'
import { hashNewPassword } from '#shared/password'
import { EmailSchema, UsernameSchema } from '@verluma/contract'

/** 在写事务前准备新账号与凭据所需的值，角色及部门仍由调用方校验。 */
export const prepareUserProvisioning = Effect.fn('users.prepareProvisioning')(function* (input: {
  readonly username: string
  readonly email?: string | null
  readonly password: string
  readonly mustChangePassword?: boolean
}) {
  const username = UsernameSchema.safeParse(input.username)
  if (!username.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { why: '开户用户名格式非法' })
  }

  const email = EmailSchema.nullish().safeParse(input.email)
  if (!email.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { why: '开户邮箱格式非法' })
  }

  const passwordHash = yield* hashNewPassword(input.password, 'password')
  return {
    user: {
      username: username.data,
      displayUsername: username.data,
      email: email.data ?? null,
      isSuperAdmin: false,
      mustChangePassword: input.mustChangePassword ?? true,
      emailVerified: false,
    },
    credential: {
      providerId: 'credential',
      password: passwordHash,
    },
  }
})
