import {
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm'
import { Clock, Context, Effect, Layer, Option } from 'effect'

import { appError } from '#shared/errors'
import { uniqueUserIds } from '#shared/user-ids'
import { dateToInstant, instantToDate } from '@verluma/db/columns'
import { sessions, users, verifications } from '@verluma/db/schema'

import { DbService, type DbServiceShape, type DrizzleDb } from './db.layer.ts'
import { EnvService, type AppEnv } from './env.ts'

type SessionPolicy = Partial<Pick<AppEnv, 'AUTH_SESSION_IDLE_SECONDS' | 'AUTH_SESSION_MAX_SECONDS'>>

// SDK 期限、最近一次主动交互和初次签发三者取最早。旧会话尚无交互时保守地按签发时间计算闲置期限。
function sessionLimits(policy?: SessionPolicy) {
  const idle = policy?.AUTH_SESSION_IDLE_SECONDS ?? 900
  const max = policy?.AUTH_SESSION_MAX_SECONDS ?? 28800
  const deadline = sql<Date>`least(${sessions.expiresAt},
    ${sessions.createdAt} + ${max} * interval '1 second',
    coalesce(${sessions.lastActiveAt}, ${sessions.createdAt}) + ${idle} * interval '1 second')`.mapWith(
    sessions.expiresAt,
  )
  return {
    max,
    deadline,
    expiresAt(createdAt: number, lastActiveAt: number, expiresAt: number) {
      return Math.min(expiresAt, createdAt + max * 1000, lastActiveAt + idle * 1000)
    },
  }
}

// 令牌、公钥和刷新序号只用于认证，在线设备列表与吊销审计均不读取。
const sessionFields = {
  id: sessions.id,
  userId: sessions.userId,
  ipAddress: sessions.ipAddress,
  userAgent: sessions.userAgent,
  deviceBound: sessions.deviceBound,
  expiresAt: sessions.expiresAt,
  createdAt: sessions.createdAt,
  updatedAt: sessions.updatedAt,
  lastActiveAt: sessions.lastActiveAt,
}

function toRecord(
  row: Pick<typeof sessions.$inferSelect, keyof typeof sessionFields>,
  limits: ReturnType<typeof sessionLimits>,
) {
  return {
    session: {
      id: row.id,
      userId: row.userId,
      ipAddress: row.ipAddress?.trim().slice(0, 128) || null,
      userAgent: row.userAgent?.trim().slice(0, 512) || null,
      deviceBound: row.deviceBound,
      expiresAt: Temporal.Instant.fromEpochMilliseconds(
        limits.expiresAt(
          row.createdAt.getTime(),
          (row.lastActiveAt ?? row.createdAt).getTime(),
          row.expiresAt.getTime(),
        ),
      ),
      createdAt: dateToInstant(row.createdAt),
      updatedAt: dateToInstant(row.updatedAt),
    },
  }
}

interface SeedSessionInput {
  readonly id: string
  readonly userId: string
  readonly token: string
  readonly expiresAt: Temporal.Instant
  readonly createdAt?: Temporal.Instant
  readonly updatedAt?: Temporal.Instant
  readonly ipAddress?: string | null
  readonly userAgent?: string | null
}

function activeOwner(d: DrizzleDb) {
  return exists(
    d
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.id, sessions.userId), eq(users.status, 'active'), isNull(users.deletedAt)),
      ),
  )
}

export function makeSessionStore(db: DbServiceShape, clock: Clock.Clock, policy?: SessionPolicy) {
  const limits = sessionLimits(policy)
  const now = () => Temporal.Instant.fromEpochMilliseconds(clock.currentTimeMillisUnsafe())
  const useDatabaseTime = clock === Context.get(Context.empty(), Clock.Clock)
  const checkedAt = () =>
    useDatabaseTime ? sql`clock_timestamp()` : sql`${now().toString()}::timestamptz`
  const live = () => gt(limits.deadline, checkedAt())

  // 行锁等待期间会话也可能到期。外层查询拿到加锁行后再读数据库时钟，注入的虚拟时钟仍由调用方推进。
  function activeAfterLock(
    d: DrizzleDb,
    sessionId: string,
    lock: 'share' | 'update',
    ...conditions: SQL[]
  ) {
    const locked = d.$with('locked_session').as(
      d
        .select({ id: sessions.id, expiresAt: limits.deadline.as('deadline') })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), activeOwner(d), ...conditions))
        .for(lock),
    )
    return d
      .with(locked)
      .select({ id: locked.id })
      .from(locked)
      .where(gt(locked.expiresAt, checkedAt()))
  }

  const listUserSessions = Effect.fnUntraced(function* (userId: string) {
    const rows = yield* db.use((d) =>
      d
        .select(sessionFields)
        .from(sessions)
        .where(and(eq(sessions.userId, userId), live()))
        .orderBy(desc(sessions.createdAt), sessions.id),
    )
    return rows.map((row) => toRecord(row, limits))
  })

  const find = Effect.fnUntraced(function* (where: SQL) {
    const [row] = yield* db.use((d) =>
      d.select(sessionFields).from(sessions).where(and(where, live())).limit(1),
    )
    return row ? toRecord(row, limits) : null
  })

  const hasActiveSession = Effect.fnUntraced(function* (
    sessionId: string,
    userId: string,
    options?: { readonly lock: true },
  ) {
    const rows = yield* db.use((d) => {
      if (options?.lock) {
        return activeAfterLock(d, sessionId, 'share', eq(sessions.userId, userId))
      }
      return d
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), live(), activeOwner(d)))
    })
    return rows.length > 0
  })

  // 必须先确认设备凭据，再按同一会话、主体及绑定状态加锁，过期或已撤销的会话不得续活。
  const recordActivity = Effect.fnUntraced(function* (
    sessionId: string,
    userId: string,
    deviceBound: boolean,
  ) {
    const [row] = yield* db.use((d) =>
      d
        .update(sessions)
        .set({ lastActiveAt: checkedAt() })
        .where(
          inArray(
            sessions.id,
            activeAfterLock(
              d,
              sessionId,
              'update',
              eq(sessions.userId, userId),
              eq(sessions.deviceBound, deviceBound),
            ),
          ),
        )
        .returning(sessionFields),
    )
    return row ? toRecord(row, limits).session.expiresAt : null
  })

  const getUserEpoch = Effect.fnUntraced(function* (userId: string) {
    const [user] = yield* db.use((d) =>
      d.select({ epoch: users.sessionEpoch }).from(users).where(eq(users.id, userId)),
    )
    if (!user) {
      return yield* appError('UNAUTHORIZED')
    }
    return user.epoch
  })

  // 与登录签发共用用户行锁。旧密码验证留下的挑战、尝试计数和 OTP 同事务失效。
  const advanceEpoch = Effect.fnUntraced(function* (userIds: readonly string[]) {
    const changed = yield* db.use((d) =>
      d
        .update(users)
        .set({ sessionEpoch: sql`${users.sessionEpoch} + 1` })
        .where(inArray(users.id, userIds))
        .returning({ id: users.id, epoch: users.sessionEpoch }),
    )
    if (changed.length !== userIds.length) {
      return yield* appError('UNAUTHORIZED')
    }
    const deleted = yield* db.use((d) =>
      d
        .delete(verifications)
        .where(
          and(
            like(verifications.identifier, '2fa-%'),
            inArray(
              verifications.value,
              changed.map((row) => row.id),
            ),
          ),
        )
        .returning({ identifier: verifications.identifier }),
    )
    if (deleted.length > 0) {
      const companions = deleted.flatMap(({ identifier }) => [
        `2fa-attempts-${identifier}`,
        `2fa-otp-${identifier}`,
      ])
      yield* db.use((d) =>
        d.delete(verifications).where(inArray(verifications.identifier, companions)),
      )
    }
    return changed
  })

  const bumpUserEpoch = (userId: string) =>
    db.withTransaction(advanceEpoch([userId])).pipe(Effect.map((rows) => rows[0]!.epoch))

  const revokeSessionById = Effect.fnUntraced(function* (sessionId: string, userId: string) {
    const [row] = yield* db.use((d) =>
      d
        .delete(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), live()))
        .returning(sessionFields),
    )
    return row ? toRecord(row, limits) : null
  })

  const revoke = Effect.fnUntraced(function* (
    userIds: readonly string[],
    keepSessionId?: string | null,
  ) {
    yield* advanceEpoch(userIds)
    const deleted = yield* db.use((d) =>
      d
        .delete(sessions)
        .where(
          and(
            inArray(sessions.userId, userIds),
            keepSessionId ? ne(sessions.id, keepSessionId) : undefined,
            // 清理物理期限内的所有旧令牌，避免日后放宽闲置策略时重新可用。
            gt(sessions.expiresAt, checkedAt()),
          ),
        )
        .returning({ id: sessions.id }),
    )
    return deleted.map((row) => row.id)
  })

  const revokeUserSessions = (
    userId: string,
    options?: { readonly keepSessionId?: string | null },
  ) => db.withTransaction(revoke([userId], options?.keepSessionId))

  const revokeUsersSessions = (userIds: readonly string[]) => {
    const ids = uniqueUserIds(userIds)
    return ids.length ? db.withTransaction(revoke(ids)).pipe(Effect.asVoid) : Effect.void
  }

  const bindDevice = Effect.fnUntraced(function* (sessionId: string, publicKey: string) {
    const changed = yield* db.use((d) =>
      d
        .update(sessions)
        .set({ deviceBound: true, publicKey })
        .where(
          inArray(
            sessions.id,
            activeAfterLock(
              d,
              sessionId,
              'update',
              eq(sessions.deviceBound, false),
              isNull(sessions.publicKey),
            ),
          ),
        )
        .returning({ id: sessions.id }),
    )
    return changed.length === 1
  })

  const getDeviceBinding = Effect.fnUntraced(function* (sessionId: string) {
    const [row] = yield* db.use((d) =>
      d
        .select({ publicKey: sessions.publicKey, refreshSlot: sessions.refreshSlot })
        .from(sessions)
        .where(
          and(eq(sessions.id, sessionId), live(), activeOwner(d), eq(sessions.deviceBound, true)),
        ),
    )
    return row?.publicKey ? { publicKey: row.publicKey, refreshSlot: row.refreshSlot } : null
  })

  const advanceDeviceRefreshSlot = Effect.fnUntraced(function* (sessionId: string, slot: number) {
    const changed = yield* db.use((d) =>
      d
        .update(sessions)
        .set({ refreshSlot: slot })
        .where(
          inArray(
            sessions.id,
            activeAfterLock(
              d,
              sessionId,
              'update',
              eq(sessions.deviceBound, true),
              isNotNull(sessions.publicKey),
              lt(sessions.refreshSlot, slot),
            ),
          ),
        )
        .returning({ id: sessions.id }),
    )
    return changed.length === 1
  })

  /** 测试夹具直接写入与 Better Auth 共用的标准会话表。 */
  const seedSession = (input: SeedSessionInput) =>
    db
      .use((d) => {
        const createdAt = input.createdAt ?? now()
        return d.insert(sessions).values({
          ...input,
          createdAt: instantToDate(createdAt),
          updatedAt: instantToDate(input.updatedAt ?? createdAt),
          expiresAt: instantToDate(input.expiresAt),
        })
      })
      .pipe(Effect.asVoid)

  return {
    limits,
    recordActivity,
    listUserSessions,
    findSessionById: (sessionId: string) => find(eq(sessions.id, sessionId)),
    findSessionByToken: (token: string) => find(eq(sessions.token, token)),
    hasActiveSession,
    getUserEpoch,
    bumpUserEpoch,
    revokeSessionById,
    revokeUserSessions,
    revokeUsersSessions,
    bindDevice,
    getDeviceBinding,
    advanceDeviceRefreshSlot,
    seedSession,
  }
}

export type SessionStoreShape = ReturnType<typeof makeSessionStore>

export class SessionStoreService extends Context.Service<SessionStoreService, SessionStoreShape>()(
  '@verluma/api/SessionStoreService',
) {
  static readonly layer = Layer.effect(
    SessionStoreService,
    Effect.gen(function* () {
      return makeSessionStore(
        yield* DbService,
        yield* Clock.Clock,
        Option.getOrUndefined(yield* Effect.serviceOption(EnvService)),
      )
    }),
  )

  static readonly layerLive = SessionStoreService.layer
}
