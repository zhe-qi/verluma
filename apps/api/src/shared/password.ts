import {
  hashPassword as betterAuthHashPassword,
  verifyPassword as betterAuthVerifyPassword,
} from 'better-auth/crypto'
import { Effect, Option } from 'effect'

import { EnvService } from '#infra/env'
import { appError, type AppError } from '#shared/errors'
import { PasswordSchema } from '@verluma/contract/primitives'
import { listedPassword } from '@verluma/db/password-policy'

/** 写入端在哈希前再次检查，覆盖服务直调及已完成预检的旧导入任务。 */
export const hashNewPassword = Effect.fnUntraced(function* (
  password: string,
  field: 'password' | 'newPassword',
) {
  const parsed = PasswordSchema.safeParse(password)
  const env = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  if (!parsed.success || listedPassword(password, env?.passwordBlocklist)) {
    const message = parsed.error?.issues[0]?.message ?? '请避开常见、公开示例或已泄露的密码'
    return yield* appError('VALIDATION_ERROR', undefined, {
      message,
      issues: [{ path: [field], message }],
    })
  }
  return yield* hashPasswordEffect(password)
})

/**
 * Effect 包装：直接复用 Better Auth `better-auth/crypto` 的 scrypt 实现生成凭据密码哈希，
 * 确保 NFKC 归一化与 `salt:derivedKey` 格式和登录校验完全同源。
 */
export function hashPasswordEffect(password: string): Effect.Effect<string, AppError> {
  return Effect.tryPromise({
    try: () => betterAuthHashPassword(password),
    catch: (cause) =>
      appError('INTERNAL_SERVER_ERROR', undefined, {
        cause,
        why: '生成凭据密码哈希失败',
      }),
  })
}

/**
 * Effect 包装：复用 Better Auth `better-auth/crypto` 校验明文密码与 `salt:derivedKey` 哈希是否匹配。
 * 哈希结构非法时由上游抛出异常，统一转为 `AppError`（fail-closed）。
 */
export function verifyPasswordEffect(
  password: string,
  storedHash: string,
): Effect.Effect<boolean, AppError> {
  return Effect.tryPromise({
    try: () => betterAuthVerifyPassword({ hash: storedHash, password }),
    catch: (cause) =>
      appError('INTERNAL_SERVER_ERROR', undefined, {
        cause,
        why: '校验凭据密码失败',
      }),
  })
}
