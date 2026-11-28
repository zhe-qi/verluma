import {
  hashPassword as betterAuthHashPassword,
  verifyPassword as betterAuthVerifyPassword,
} from 'better-auth/crypto'
import { Effect } from 'effect'

import { appError, type AppError } from '#shared/errors'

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
