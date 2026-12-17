import { and, eq, inArray, isNull, like, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { userDepartment } from '#shared/scope-strategy'
import { instantToDate } from '@verluma/db/columns'
import {
  accounts,
  users,
  twoFactors,
  passkeys,
  verifications,
  toDomainUser,
} from '@verluma/db/schema'

/** 凭据登录账号的固定 Provider 标识（与 Better Auth 约定一致） */
const CREDENTIAL_PROVIDER_ID = 'credential'

/**
 * 读取登录主体档案与所属部门（六边形出站适配器）：
 * 壳层只依赖本函数的返回结构，不再直接拼 Drizzle 查询。
 * 软删除账号一律视为不存在，避免已删除用户继续通过会话访问。
 */
export const findAuthProfileRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        user: users,
        department: userDepartment,
      })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1),
  )
  const row = rows[0]
  return row ? { ...row, user: toDomainUser(row.user) } : null
})

/** 在写事务内锁定审计前快照，确保记录对应本次更新。 */
export const lockProfileSnapshotRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .for('update'),
  )
  return row ?? null
})

/** 更新当前用户资料，返回实际写入后的用户。 */
export const updateAuthProfileRepo = Effect.fnUntraced(function* (
  userId: string,
  patch: { readonly name?: string; readonly email?: string | null },
  updatedAt: Temporal.Instant,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({
        ...patch,
        emailVerified:
          patch.email === undefined
            ? undefined
            : sql`case when ${users.email} is distinct from ${patch.email}
                   then false else ${users.emailVerified} end`,
        updatedAt: instantToDate(updatedAt),
      })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .returning(),
  )
  return rows[0] ? toDomainUser(rows[0]) : null
})

/** 读取用户凭据登录账号（`providerId = 'credential'`），用于修改密码前校验当前密码 */
export const findCredentialAccountRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ id: accounts.id, password: accounts.password })
      .from(accounts)
      .where(and(eq(accounts.userId, userId), eq(accounts.providerId, CREDENTIAL_PROVIDER_ID)))
      .limit(1),
  )
  return rows[0] ?? null
})

/**
 * 仅当凭据密码仍等于事务外校验时读到的旧哈希时才原子更新新哈希。
 * 使用单条条件 `UPDATE ... WHERE user_id = $1 AND provider_id = 'credential' AND password = $old RETURNING`，
 * 若期间管理员 `resetUserPassword` 或其他改密已改写密码则命中 0 行，由壳层拒绝覆盖。
 */
export const updateCredentialPasswordIfUnchangedRepo = Effect.fnUntraced(function* (
  userId: string,
  expectedPasswordHash: string,
  nextPasswordHash: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(accounts)
      .set({ password: nextPasswordHash, updatedAt: instantToDate(now) })
      .where(
        and(
          eq(accounts.userId, userId),
          eq(accounts.providerId, CREDENTIAL_PROVIDER_ID),
          eq(accounts.password, expectedPasswordHash),
        ),
      )
      .returning({ id: accounts.id }),
  )
  return rows.length > 0
})

export const updateUserMustChangePasswordRepo = Effect.fnUntraced(function* (
  userId: string,
  mustChangePassword: boolean,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({ mustChangePassword, updatedAt: instantToDate(now) })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .returning({ id: users.id }),
  )
  return rows.length > 0
})

/** 登录挑战保存用户 ID，配对的尝试计数通过挑战标识关联。 */
export const deletePendingTwoFactorChallengesRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  yield* db.use((d) => {
    const owned = and(eq(verifications.value, userId), like(verifications.identifier, '2fa-%'))
    const attempts = d
      .select({ identifier: sql<string>`'2fa-attempts-' || ${verifications.identifier}` })
      .from(verifications)
      .where(owned)
    return d.delete(verifications).where(or(owned, inArray(verifications.identifier, attempts)))
  })
})

export const lockActiveUserByIdRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt)))
      .for('update')
      .limit(1),
  )
  return rows[0] ?? null
})

export const findStepUpFactorRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: twoFactors.id, secret: twoFactors.secret })
      .from(twoFactors)
      .where(and(eq(twoFactors.userId, userId), eq(twoFactors.verified, true)))
      .limit(1),
  )
  return row
})

export const findStepUpPasskeyRepo = Effect.fnUntraced(function* (
  userId: string,
  credentialID: string,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: passkeys.id, publicKey: passkeys.publicKey, counter: passkeys.counter })
      .from(passkeys)
      .where(and(eq(passkeys.userId, userId), eq(passkeys.credentialID, credentialID)))
      .limit(1),
  )
  return row
})

export const advancePasskeyRepo = Effect.fnUntraced(function* (
  userId: string,
  id: string,
  previous: number,
  next: number,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .update(passkeys)
      .set({ counter: next })
      .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId), eq(passkeys.counter, previous)))
      .returning({ id: passkeys.id }),
  )
  return Boolean(row)
})
