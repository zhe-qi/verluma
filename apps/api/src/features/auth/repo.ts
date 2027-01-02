import { and, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { userDepartment, userDepartmentIds } from '#shared/data-scope/strategy'
import { instantToDate } from '@verluma/db/columns'
import {
  accounts,
  users,
  twoFactors,
  passkeys,
  toDomainUser,
  storageDeleteQueue,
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

/** 在写事务内一并锁定账号状态与审计前快照。 */
export const lockProfileSnapshotRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({
        snapshot: { name: users.name, email: users.email },
        image: users.image,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
        twoFactorEnabled: users.twoFactorEnabled,
      })
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .for('update'),
  )
  return row ?? null
})

/** 更新当前用户资料，返回实际写入后的用户。 */
export const updateAuthProfileRepo = Effect.fnUntraced(function* (
  userId: string,
  patch: { readonly name?: string; readonly email?: string | null; readonly image?: string | null },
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

// 上传前登记超时回收。只有在绑定头像的事务内才能撤销，进程中断或事务回滚时保留记录。
export const queueAvatarDeleteRepo = Effect.fnUntraced(function* (
  objectKey: string,
  pending = false,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const nextRetryAt = pending ? now.add({ minutes: 30 }) : now
  yield* db.use((d) =>
    d
      .insert(storageDeleteQueue)
      .values({ objectKey, reason: pending ? 'avatar_pending' : 'avatar_replaced', nextRetryAt }),
  )
  return nextRetryAt
})

export const bindAvatarRepo = Effect.fnUntraced(function* (
  key: string,
  expiresAt: Temporal.Instant,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  if (Temporal.Instant.compare(now, expiresAt) >= 0) {
    return false
  }
  const rows = yield* db.use((d) =>
    d
      .delete(storageDeleteQueue)
      .where(
        and(
          eq(storageDeleteQueue.objectKey, key),
          eq(storageDeleteQueue.reason, 'avatar_pending'),
          eq(storageDeleteQueue.nextRetryAt, expiresAt),
        ),
      )
      .returning({ id: storageDeleteQueue.id }),
  )
  return rows.length === 1
})

export const currentAvatarRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const [user] = yield* db.use((d) =>
    d
      .select({ image: users.image, departmentIds: userDepartmentIds })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt))),
  )
  return user
})
