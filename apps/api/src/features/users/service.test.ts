import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { beforeAll, vi } from 'vitest'

import { toLoginLog } from '#features/audit-logs/logic'
import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { appError, type AppError } from '#shared/errors'
import { loadPrincipalFromDb, loadActiveActionPrincipals } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { setUserDepartment } from '#shared/scope-strategy'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub } from '#testing/stubs/index'
import { LoginLogSchema } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import { loginLogs, roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import {
  batchRemoveUsers,
  batchUpdateUserStatus,
  listUsers,
  listUserSessions,
  removeUser,
  resetUserPassword,
  revokeAllUserSessions,
  revokeUserSession,
  updateUser,
  withSessionRevocationTransaction,
} from './service.ts'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '测试管理员',
  email: 'admin@example.test',
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: null,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

const baseListInput = {
  page: 1,
  pageSize: 20,
  sortBy: 'createdAt',
  sortOrder: 'desc',
} as const

describe('用户列表按角色筛选（PGlite）', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })
  beforeAll(async () => {
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  /** 新建一名同时绑定「成员」与「部门管理员」两个角色的用户，用于验证一对多不膨胀 */
  const createDualRoleUser = Effect.gen(function* () {
    const db = yield* DbService
    const [created] = yield* db.use((d) =>
      d
        .insert(users)
        .values({
          name: '双角色成员',
          username: 'dual-role-member',
          email: 'dual-role@example.test',
          status: 'active',
        })
        .returning({ id: users.id }),
    )
    const userId = created?.id
    if (!userId) {
      return yield* Effect.die(new Error('双角色用户写入未返回主键'))
    }
    yield* db.use((d) =>
      d.insert(userRoles).values([
        { userId, roleId: SEED_IDS.roleMember },
        { userId, roleId: SEED_IDS.roleDeptManager },
      ]),
    )
    return userId
  })

  it.effect('批量复核动作权限时排除强制改密账号和停用角色', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = yield* createDualRoleUser
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ status: 'disabled' })
              .where(eq(roles.id, SEED_IDS.roleDeptManager)),
          )
          const principals = yield* loadActiveActionPrincipals([id])
          assert.deepEqual(
            principals.map((p) => p.roles.map((role) => role.id)),
            [[SEED_IDS.roleMember]],
          )
          yield* db.use((d) =>
            d.update(users).set({ mustChangePassword: true }).where(eq(users.id, id)),
          )
          assert.deepEqual(yield* loadActiveActionPrincipals([id]), [])
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('按已安装的 Schema 验证部门范围；未安装时所有非 ALL 角色只能看到本人', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [schema] = yield* db.executeRows<{ installed: boolean }>(
            sql`select to_regclass('public.user_departments') is not null as installed`,
          )
          const installed = schema!.installed
          const peerId = yield* createDualRoleUser
          if (installed) {
            yield* setUserDepartment(peerId, SEED_IDS.deptRd)
          }
          for (const scope of [
            'DEPT_ONLY',
            'DEPT_AND_CHILDREN',
            'CUSTOM',
            'SELF_ONLY',
            'ALL',
          ] as const) {
            yield* db.use((d) =>
              d.update(roles).set({ dataScope: scope }).where(eq(roles.id, SEED_IDS.roleMember)),
            )
            const member = yield* loadPrincipalFromDb(SEED_IDS.userMember)
            assert.isNotNull(member)
            const effective =
              scope === 'ALL'
                ? 'ALL'
                : installed && (scope === 'DEPT_ONLY' || scope === 'DEPT_AND_CHILDREN')
                  ? scope
                  : 'SELF_ONLY'
            assert.equal(member!.dataScope, effective)
            assert.equal(member!.departmentId, installed ? SEED_IDS.deptRd : null)
            const result = yield* listUsers(baseListInput).pipe(
              Effect.provideService(CurrentActor, member!),
            )
            const expected =
              effective === 'ALL'
                ? [SEED_IDS.userMember, SEED_IDS.userSuperAdmin, peerId]
                : effective === 'SELF_ONLY'
                  ? [SEED_IDS.userMember]
                  : [SEED_IDS.userMember, peerId]
            assert.sameMembers(
              result.items.map((user) => user.id),
              expected,
            )
            assert.equal(result.pagination.total, expected.length)
          }
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('同一用户拥有 2 个角色时按共享角色筛选，total 与行数均不膨胀', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const dualRoleUserId = yield* createDualRoleUser

          const shared = yield* listUsers({ ...baseListInput, roleId: SEED_IDS.roleMember })
          const sharedIds = shared.items.map((user) => user.id)
          assert.equal(shared.pagination.total, 2)
          assert.lengthOf(sharedIds, 2)
          assert.equal(new Set(sharedIds).size, sharedIds.length)
          assert.deepEqual([...sharedIds].sort(), [SEED_IDS.userMember, dualRoleUserId].sort())
          const dualRoles = shared.items.find((user) => user.id === dualRoleUserId)?.roleIds ?? []
          assert.deepEqual(
            [...dualRoles].sort(),
            [SEED_IDS.roleDeptManager, SEED_IDS.roleMember].sort(),
          )

          const exclusive = yield* listUsers({
            ...baseListInput,
            roleId: SEED_IDS.roleDeptManager,
          })
          assert.equal(exclusive.pagination.total, 1)
          assert.deepEqual(
            exclusive.items.map((user) => user.id),
            [dualRoleUserId],
          )
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provideService(CurrentActor, actor), Effect.provide(harness.dbLayer)),
  )

  it.effect('不传 roleId 时保持既有全量列表行为', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const dualRoleUserId = yield* createDualRoleUser

          const all = yield* listUsers(baseListInput)
          const ids = all.items.map((user) => user.id)
          assert.equal(all.pagination.total, 3)
          assert.lengthOf(ids, 3)
          assert.equal(new Set(ids).size, ids.length)
          assert.deepEqual(
            [...ids].sort(),
            [SEED_IDS.userSuperAdmin, SEED_IDS.userMember, dualRoleUserId].sort(),
          )
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provideService(CurrentActor, actor), Effect.provide(harness.dbLayer)),
  )

  it.effect('已软删除或停用的角色不参与筛选，与列表装配角色口径一致', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          yield* createDualRoleUser

          yield* db.use((d) =>
            d.update(roles).set({ deletedAt: now }).where(eq(roles.id, SEED_IDS.roleDeptManager)),
          )
          const softDeleted = yield* listUsers({
            ...baseListInput,
            roleId: SEED_IDS.roleDeptManager,
          })
          assert.equal(softDeleted.pagination.total, 0)
          assert.deepEqual(softDeleted.items, [])

          yield* db.use((d) =>
            d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, SEED_IDS.roleMember)),
          )
          const disabled = yield* listUsers({ ...baseListInput, roleId: SEED_IDS.roleMember })
          assert.equal(disabled.pagination.total, 0)
          assert.deepEqual(disabled.items, [])
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provideService(CurrentActor, actor), Effect.provide(harness.dbLayer)),
  )

  it.effect(
    '管理员可查看、单条强退和全部下线目标用户在线会话，禁用/删除用户同步清理 Redis 会话',
    () => {
      const redisLayer = redisLayerStub()
      const layer = Layer.mergeAll(
        harness.dbLayer,
        redisLayer,
        SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
        AuthzService.layer.pipe(Layer.provide(redisLayer)),
        auditLayerStub(),
      )
      return Effect.gen(function* () {
        const db = yield* DbService
        const sessionStore = yield* SessionStoreService
        const targetUserId = randomUUID()
        const batchUserId = randomUUID()
        const expiresAt = Temporal.Instant.fromEpochMilliseconds(
          (yield* Clock.currentTimeMillis) + 3_600_000,
        )

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(users).values([
                {
                  id: targetUserId,
                  name: '会话目标用户',
                  username: `target-${targetUserId.slice(0, 8)}`,
                  email: `target-${targetUserId.slice(0, 8)}@example.test`,
                  status: 'active',
                },
                {
                  id: batchUserId,
                  name: '批量会话用户',
                  username: `batch-${batchUserId.slice(0, 8)}`,
                  email: `batch-${batchUserId.slice(0, 8)}@example.test`,
                  status: 'active',
                },
              ]),
            )

            const sessA = randomUUID()
            const sessB = randomUUID()
            const sessC = randomUUID()
            yield* sessionStore.seedSession({
              id: sessA,
              userId: targetUserId,
              token: `tok-${sessA}`,
              ipAddress: '10.1.0.1',
              userAgent: 'Edge',
              expiresAt,
            })
            yield* sessionStore.seedSession({
              id: sessB,
              userId: targetUserId,
              token: `tok-${sessB}`,
              ipAddress: '10.1.0.2',
              userAgent: 'Safari',
              expiresAt,
            })

            const listed = yield* listUserSessions(targetUserId)
            assert.deepEqual(listed.items.map((item) => item.id).sort(), [sessA, sessB].sort())

            const revoked = yield* revokeUserSession({ id: targetUserId, sessionId: sessA })
            assert.deepEqual(revoked, { id: sessA, revoked: true })
            assert.isNull(yield* sessionStore.findSessionById(sessA))

            const allRevoked = yield* revokeAllUserSessions(targetUserId)
            assert.deepEqual(allRevoked, { userId: targetUserId, revokedCount: 1 })
            assert.isNull(yield* sessionStore.findSessionById(sessB))

            const revokedLogs = yield* db.use((d) =>
              d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
            )
            assert.equal(revokedLogs.filter((row) => row.eventType === 'session_revoked').length, 2)

            // 停用、批量停用与批量删除也会撤销目标用户在 Redis 中的活跃会话
            // 刚吊销的同毫秒登录会被会话水位线拦截，推进测试时钟后再模拟新登录。
            yield* TestClock.adjust('1 second')
            yield* sessionStore.seedSession({
              id: sessC,
              userId: targetUserId,
              token: `tok-${sessC}`,
              expiresAt,
            })
            assert.isTrue(yield* sessionStore.hasActiveSession(sessC, targetUserId))
            // 调用方自有事务未提交时，内部保存点成功也不能踢掉用户。
            const rolledBack = yield* Effect.flip(
              db.withTransaction(
                Effect.gen(function* () {
                  yield* updateUser({ id: targetUserId, status: 'disabled' })
                  return yield* Effect.fail('rollback' as const)
                }),
              ),
            )
            assert.equal(rolledBack, 'rollback')
            assert.isTrue(yield* sessionStore.hasActiveSession(sessC, targetUserId))
            yield* updateUser({ id: targetUserId, status: 'disabled' })
            assert.isNull(yield* sessionStore.findSessionById(sessC))

            const sessD = randomUUID()
            yield* sessionStore.seedSession({
              id: sessD,
              userId: batchUserId,
              token: `tok-${sessD}`,
              expiresAt,
            })
            // 外层接管吊销时，保存点的成功也不能让回滚的批次撤销会话。
            const disable = batchUpdateUserStatus({ ids: [batchUserId], status: 'disabled' })
            const cancelled = yield* Effect.flip(
              withSessionRevocationTransaction(
                disable.pipe(Effect.andThen(Effect.fail('cancelled' as const))),
              ),
            )
            assert.strictEqual(cancelled, 'cancelled')
            const [unchanged] = yield* db.use((d) =>
              d.select({ status: users.status }).from(users).where(eq(users.id, batchUserId)),
            )
            assert.strictEqual(unchanged?.status, 'active')
            assert.isTrue(yield* sessionStore.hasActiveSession(sessD, batchUserId))
            yield* disable
            assert.isNull(yield* sessionStore.findSessionById(sessD))

            const sessE = randomUUID()
            yield* TestClock.adjust('1 second')
            yield* sessionStore.seedSession({
              id: sessE,
              userId: batchUserId,
              token: `tok-${sessE}`,
              expiresAt,
            })
            assert.isTrue(yield* sessionStore.hasActiveSession(sessE, batchUserId))
            yield* batchRemoveUsers({ ids: [batchUserId] })
            assert.isNull(yield* sessionStore.findSessionById(sessE))
          }).pipe(Effect.scoped),
          Effect.gen(function* () {
            yield* db.use((d) => d.delete(loginLogs).where(eq(loginLogs.userId, targetUserId)))
            yield* db.use((d) => d.delete(users).where(eq(users.id, targetUserId)))
            yield* db.use((d) => d.delete(users).where(eq(users.id, batchUserId)))
          }).pipe(Effect.ignore),
        )
      }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provideService(CurrentRequestContext, {
          traceId: 'trace-users-session-test',
          ipAddress: '127.0.0.1',
          userAgent: 'vitest',
          authMode: 'cookie',
          sessionId: 'admin-self-session',
          user: actor,
        }),
        Effect.provide(layer),
      )
    },
  )

  it.effect('用户会话管理覆盖故障显式报错、超长头截断、单条 SQL 列表与范围/自踢/跨用户负例', () => {
    const logs: AuditLogInput[] = []
    const redisLayer = redisLayerStub()
    const baseLayer = Layer.mergeAll(
      harness.dbLayer,
      redisLayer,
      SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
      AuthzService.layer.pipe(Layer.provide(redisLayer)),
      auditLayerStub(logs),
    )
    const extractCode = <A>(exit: Exit.Exit<A, AppError>) =>
      Exit.isFailure(exit) ? (Cause.squash(exit.cause) as AppError).code : null

    return Effect.gen(function* () {
      const db = yield* DbService
      const sessionStore = yield* SessionStoreService
      const targetUserId = randomUUID()
      const deletedUserId = randomUUID()
      const otherUserId = randomUUID()
      const now = yield* currentInstant
      const expiresAt = now.add({ hours: 1 })

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* db.use((d) =>
            d.insert(users).values([
              {
                id: targetUserId,
                name: '范围测试用户',
                username: `scope-${targetUserId.slice(0, 8)}`,
                email: `scope-${targetUserId.slice(0, 8)}@example.test`,
                status: 'active',
              },
              {
                id: otherUserId,
                name: '另一测试用户',
                username: `other-${otherUserId.slice(0, 8)}`,
                email: `other-${otherUserId.slice(0, 8)}@example.test`,
                status: 'active',
              },
              {
                id: deletedUserId,
                name: '已删除用户',
                username: `del-${deletedUserId.slice(0, 8)}`,
                email: `del-${deletedUserId.slice(0, 8)}@example.test`,
                status: 'disabled',
                deletedAt: instantToDate(now),
              },
            ]),
          )

          // 1. listUserSessions 仅执行 1 条 PG 查询（不查 user_roles / roles）
          const pgSpy = vi.spyOn(harness.pg, 'query')
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* listUserSessions(targetUserId)
              const queries = pgSpy.mock.calls.map(([q]) => String(q))
              assert.equal(queries.length, 1)
              assert.isFalse(queries.some((q) => /user_roles|"roles"/i.test(q)))
            }),
            Effect.sync(() => pgSpy.mockRestore()),
          )

          // 2. 负例：软删用户 404；越界用户 403；自踢全部 403；踢当前会话 403；跨用户 sessionId 404
          assert.equal(
            extractCode(yield* Effect.exit(listUserSessions(deletedUserId))),
            'NOT_FOUND',
          )
          const selfOnlyActor: AuthenticatedUser = {
            ...actor,
            id: SEED_IDS.userMember,
            isSuperAdmin: false,
            dataScope: 'SELF_ONLY',
            roles: [
              { id: SEED_IDS.roleMember, code: 'member', permissions: ['user:read', 'user:write'] },
            ],
          }
          assert.equal(
            extractCode(
              yield* Effect.exit(
                listUserSessions(targetUserId).pipe(
                  Effect.provideService(CurrentActor, selfOnlyActor),
                ),
              ),
            ),
            'DATA_SCOPE_DENIED',
          )
          assert.equal(
            extractCode(yield* Effect.exit(revokeAllUserSessions(actor.id))),
            'FORBIDDEN',
          )
          assert.equal(
            extractCode(
              yield* Effect.exit(
                revokeUserSession({ id: targetUserId, sessionId: 'admin-self-session' }),
              ),
            ),
            'FORBIDDEN',
          )

          const otherSessId = randomUUID()
          yield* sessionStore.seedSession({
            id: otherSessId,
            userId: otherUserId,
            token: `tok-${otherSessId}`,
            expiresAt,
          })
          assert.equal(
            extractCode(
              yield* Effect.exit(revokeUserSession({ id: targetUserId, sessionId: otherSessId })),
            ),
            'NOT_FOUND',
          )

          // 3. 0 会话时 revokeAllUserSessions 返回 revokedCount: 0 且不写 session_revoked 登录日志
          assert.deepEqual(yield* revokeAllUserSessions(targetUserId), {
            userId: targetUserId,
            revokedCount: 0,
          })
          const zeroLogs = yield* db.use((d) =>
            d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
          )
          assert.equal(zeroLogs.length, 0)

          // 4. 超长 UA(1000) / traceId(200) 调用 revokeAllUserSessions 必须截断并通过 LoginLogSchema 校验
          const longUaSessId = randomUUID()
          yield* TestClock.adjust('1 second')
          yield* sessionStore.seedSession({
            id: longUaSessId,
            userId: targetUserId,
            token: `tok-${longUaSessId}`,
            expiresAt,
          })
          yield* revokeAllUserSessions(targetUserId).pipe(
            Effect.provideService(CurrentRequestContext, {
              traceId: 't'.repeat(200),
              ipAddress: '1'.repeat(200),
              userAgent: 'U'.repeat(1_000),
              authMode: 'cookie',
              sessionId: 'admin-self-session',
              user: actor,
            }),
          )
          const [insertedLog] = yield* db.use((d) =>
            d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
          )
          assert.isDefined(insertedLog)
          const parsedLog = LoginLogSchema.parse(toLoginLog(insertedLog!))
          assert.equal(parsedLog.userAgent?.length, 512)
          assert.equal(parsedLog.ipAddress?.length, 128)
          assert.equal(parsedLog.traceId.length, 128)

          // 5. Redis 吊销故障时 revokeUserSession / revokeAllUserSessions / resetUserPassword 均显式报错且不写假审计与登录日志
          const faultAuditLogs: AuditLogInput[] = []
          const beforeLogCount = (yield* db.use((d) =>
            d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
          )).length
          const failingStore = SessionStoreService.of({
            ...sessionStore,
            revokeSessionById: () =>
              Effect.fail(appError('INTERNAL_SERVER_ERROR', undefined, { why: 'redis-down' })),
            revokeUserSessions: () =>
              Effect.fail(appError('INTERNAL_SERVER_ERROR', undefined, { why: 'redis-down' })),
          })
          const faultLayer = Layer.mergeAll(
            Layer.succeed(SessionStoreService, failingStore),
            auditLayerStub(faultAuditLogs),
          )

          assert.equal(
            extractCode(
              yield* Effect.exit(
                revokeUserSession({ id: targetUserId, sessionId: otherSessId }).pipe(
                  Effect.provide(faultLayer),
                ),
              ),
            ),
            'INTERNAL_SERVER_ERROR',
          )
          assert.equal(
            extractCode(
              yield* Effect.exit(
                revokeAllUserSessions(targetUserId).pipe(Effect.provide(faultLayer)),
              ),
            ),
            'INTERNAL_SERVER_ERROR',
          )
          assert.equal(faultAuditLogs.length, 0)
          const afterLogCount = (yield* db.use((d) =>
            d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
          )).length
          assert.equal(afterLogCount, beforeLogCount)

          assert.equal(
            extractCode(
              yield* Effect.exit(
                resetUserPassword({
                  id: targetUserId,
                  newPassword: 'ResetFailPass!2026',
                  mustChangePassword: true,
                }).pipe(Effect.provide(faultLayer)),
              ),
            ),
            'INTERNAL_SERVER_ERROR',
          )
          // 停用与软删除同理：Redis 权威吊销失败时必须显式报错，不得静默返回成功
          assert.equal(
            extractCode(
              yield* Effect.exit(
                updateUser({ id: otherUserId, status: 'disabled' }).pipe(
                  Effect.provide(faultLayer),
                ),
              ),
            ),
            'INTERNAL_SERVER_ERROR',
          )
          assert.equal(
            extractCode(
              yield* Effect.exit(removeUser(otherUserId).pipe(Effect.provide(faultLayer))),
            ),
            'INTERNAL_SERVER_ERROR',
          )
        }).pipe(Effect.scoped),
        Effect.gen(function* () {
          yield* db.use((d) => d.delete(loginLogs).where(eq(loginLogs.userId, targetUserId)))
          yield* db.use((d) => d.delete(users).where(eq(users.id, targetUserId)))
          yield* db.use((d) => d.delete(users).where(eq(users.id, otherUserId)))
          yield* db.use((d) => d.delete(users).where(eq(users.id, deletedUserId)))
        }).pipe(Effect.ignore),
      )
    }).pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provideService(CurrentRequestContext, {
        traceId: 'trace-users-session-negatives',
        ipAddress: '127.0.0.1',
        userAgent: 'vitest',
        authMode: 'cookie',
        sessionId: 'admin-self-session',
        user: actor,
      }),
      Effect.provide(baseLayer),
    )
  })
})
