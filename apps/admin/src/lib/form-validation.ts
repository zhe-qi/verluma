import { m } from '@/paraglide/messages.js'
import { z } from 'zod'

import {
  ChangePasswordInputSchema,
  CodeKeySchema,
  PasswordSchema,
  UsernameSchema,
} from '@verluma/contract'

function localizeStringSchema(
  schema: z.ZodType<string, string>,
  message: (issue: z.ZodIssue) => string,
) {
  return z.string().transform((value, context) => {
    // 保留契约的输入规范化，仅替换本地校验消息。
    const result = schema.safeParse(value)
    if (result.success) {
      return result.data
    }

    for (const issue of result.error.issues) {
      context.addIssue({ ...issue, message: message(issue), continue: true })
    }
    return value
  })
}

export const LocalizedPasswordSchema = localizeStringSchema(PasswordSchema, (issue) => {
  if (issue.code === 'too_small') {
    return m.login_password_min({ length: issue.minimum })
  }
  if (issue.code === 'too_big') {
    return m.login_password_max({ length: issue.maximum })
  }
  return m.login_password_blocked()
})

export const LocalizedUsernameSchema = localizeStringSchema(UsernameSchema, (issue) =>
  issue.code === 'invalid_format' ? m.validation_username_format() : issue.message,
)

export const ChangePasswordFormSchema = z
  .object({
    currentPassword: localizeStringSchema(
      ChangePasswordInputSchema.shape.currentPassword,
      (issue) =>
        issue.code === 'too_big'
          ? m.login_password_max({ length: issue.maximum })
          : m.login_current_password_prompt(),
    ),
    newPassword: LocalizedPasswordSchema,
    confirmPassword: z.string().min(1, { error: () => m.login_confirm_password_prompt() }),
  })
  .refine(
    (value) => value.newPassword.normalize('NFKC') !== value.currentPassword.normalize('NFKC'),
    {
      path: ['newPassword'],
      error: () => m.login_password_unchanged(),
    },
  )
  .refine((value) => value.newPassword === value.confirmPassword, {
    path: ['confirmPassword'],
    error: () => m.login_passwords_differ(),
  })

export const LocalizedCodeKeySchema = localizeStringSchema(CodeKeySchema, (issue) =>
  issue.code === 'invalid_format' ? m.validation_code_key_format() : issue.message,
)
