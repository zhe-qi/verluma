import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { beforeAll, vi } from 'vitest'

import { toLoginLog } from '#features/audit-logs/logic'
import { AuditService, type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { resolveActionAuthority } from '#shared/data-scope/plan'
import { setUserDepartment } from '#shared/data-scope/strategy'
import { appError, type AppError } from '#shared/errors'
import { loadPrincipalFromDb, loadActiveActionPrincipals } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub } from '#testing/stubs/index'
import { LoginLogSchema } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import { accounts, auditLogs, loginLogs, roles, userRoles, users } from '@verluma/db/schema'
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
} from './service.ts'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '测试管理员',
  email: 'admin@example.test',
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: null,
  roles: [],
}

const secondRoleId = '0195b4e2-0000-7000-8000-000000000777'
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

  /** 新建一名同时绑定两个账号级角色的用户，用于验证一对多不膨胀 */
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
      d
        .insert(roles)
        .values({ id: secondRoleId, name: '第二个角色', code: 'second', dataScope: 'SELF_ONLY' }),
    )
    yield* db.use((d) =>
      d.insert(userRoles).values([
        { userId, roleId: SEED_IDS.roleMember },
        { userId, roleId: secondRoleId },
      ]),
    )
    return userId
  })

  it.effect('企业托管账号不能由管理员重置密码或手动启用，批量操作整体拒绝', () => {
    const audit: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = randomUUID()
          const peerId = randomUUID()
          yield* db.use((d) =>
            d.insert(users).values([
              {
                id,
                username: 'enterprise_managed',
                name: '托管用户',
                enterpriseManaged: true,
                status: 'disabled',
              },
              { id: peerId, username: 'local_peer', name: '本地用户', status: 'disabled' },
            ]),
          )
          assert.equal(
            (yield* Effect.flip(
              resetUserPassword({ id, newPassword: 'Test-password-123', mustChangePassword: true }),
            )).code,
            'FORBIDDEN',
          )
          assert.equal((yield* Effect.flip(updateUser({ id, status: 'active' }))).code, 'FORBIDDEN')
          assert.equal(
            (yield* Effect.flip(batchUpdateUserStatus({ ids: [peerId, id], status: 'active' })))
              .code,
            'FORBIDDEN',
          )
          assert.isEmpty(
            yield* db.use((d) => d.select().from(accounts).where(eq(accounts.userId, id))),
          )
          for (const userId of [peerId, id]) {
            const [user] = yield* db.use((d) => d.select().from(users).where(eq(users.id, userId)))
            assert.equal(user?.status, 'disabled')
          }
          assert.isEmpty(audit)
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            AuthzService.layer,
            auditLayerStub(audit),
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      )
  })

  it.effect('批量复核动作权限时排除强制改密账号和停用角色', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = yield* createDualRoleUser
          yield* db.use((d) =>
            d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, secondRoleId)),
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

  it.effect('按已安装的 Schema 验证部门范围；未安装时部门授权失效', () =>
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
              d
                .update(roles)
                .set({ dataScope: scope, permissions: ['user:read'] })
                .where(eq(roles.id, SEED_IDS.roleMember)),
            )
            const departmentRole = scope === 'DEPT_ONLY' || scope === 'DEPT_AND_CHILDREN'
            yield* db.use((d) =>
              d
                .update(userRoles)
                .set({ departmentId: departmentRole ? SEED_IDS.deptRd : null })
                .where(
                  and(
                    eq(userRoles.userId, SEED_IDS.userMember),
                    eq(userRoles.roleId, SEED_IDS.roleMember),
                  ),
                ),
            )
            const member = yield* loadPrincipalFromDb(SEED_IDS.userMember, true)
            assert.isNotNull(member)
            const effective =
              scope === 'ALL' ? 'ALL' : departmentRole ? (installed ? scope : 'NONE') : 'SELF_ONLY'
            assert.equal(resolveActionAuthority(member!, 'user:read').dataScope, effective)
            assert.equal(member!.departmentId, installed ? SEED_IDS.deptRd : null)
            const result = yield* listUsers(baseListInput).pipe(
              Effect.provideService(CurrentActor, member!),
            )
            const expected =
              effective === 'ALL'
                ? [SEED_IDS.userMember, SEED_IDS.userSuperAdmin, peerId]
                : effective === 'NONE'
                  ? []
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
      .pipe(Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer))),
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
          assert.deepEqual([...dualRoles].sort(), [secondRoleId, SEED_IDS.roleMember].sort())

          const exclusive = yield* listUsers({
            ...baseListInput,
            roleId: secondRoleId,
          })
          assert.equal(exclusive.pagination.total, 1)
          assert.deepEqual(
            exclusive.items.map((user) => user.id),
            [dualRoleUserId],
          )
        }).pipe(Effect.scoped),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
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
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
  )

  it.effect('已软删除或停用的角色不参与筛选，与列表装配角色口径一致', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          yield* createDualRoleUser

          yield* db.use((d) =>
            d.update(roles).set({ deletedAt: now }).where(eq(roles.id, secondRoleId)),
          )
          const softDeleted = yield* listUsers({
            ...baseListInput,
            roleId: secondRoleId,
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
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
  )

  it.effect(
    '管理员可查看、单条强退和全部下线目标用户在线会话，禁用或删除后会话与业务审计共同提交或回滚',
    () => {
      const redisLayer = redisLayerStub()
      const layer = Layer.mergeAll(
        harness.dbLayer,
        redisLayer,
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
        AuthzService.layer.pipe(Layer.provide(redisLayer)),
        AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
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

            yield* sessionStore.seedSession({
              id: sessC,
              userId: targetUserId,
              token: `tok-${sessC}`,
              expiresAt,
            })
            assert.isTrue(yield* sessionStore.hasActiveSession(sessC, targetUserId))
            const readAudits = db.use((d) =>
              d
                .select({ action: auditLogs.action })
                .from(auditLogs)
                .where(eq(auditLogs.resourceId, targetUserId)),
            )
            assert.lengthOf(yield* readAudits, 2)
            // 同一事务须立即看到撤销，外层回滚后账号、审计、会话和代次一起恢复。
            const epoch = yield* sessionStore.getUserEpoch(targetUserId)
            const rolledBack = yield* Effect.flip(
              db.withTransaction(
                Effect.gen(function* () {
                  yield* updateUser({ id: targetUserId, status: 'disabled' })
                  assert.isFalse(yield* sessionStore.hasActiveSession(sessC, targetUserId))
                  assert.strictEqual(yield* sessionStore.getUserEpoch(targetUserId), epoch + 1)
                  assert.lengthOf(yield* readAudits, 3)
                  return yield* Effect.fail('rollback' as const)
                }),
              ),
            )
            assert.equal(rolledBack, 'rollback')
            assert.lengthOf(yield* readAudits, 2)
            assert.strictEqual(yield* sessionStore.getUserEpoch(targetUserId), epoch)
            assert.isTrue(yield* sessionStore.hasActiveSession(sessC, targetUserId))
            yield* updateUser({ id: targetUserId, status: 'disabled' })
            assert.isNull(yield* sessionStore.findSessionById(sessC))
            assert.lengthOf(yield* readAudits, 3)
            assert.strictEqual(yield* sessionStore.getUserEpoch(targetUserId), epoch + 1)

            const sessD = randomUUID()
            yield* sessionStore.seedSession({
              id: sessD,
              userId: batchUserId,
              token: `tok-${sessD}`,
              expiresAt,
            })
            // 批量更新使用保存点，验证外层取消时会话也能恢复。
            const disable = batchUpdateUserStatus({ ids: [batchUserId], status: 'disabled' })
            const cancelled = yield* Effect.flip(
              db.withTransaction(disable.pipe(Effect.andThen(Effect.fail('cancelled' as const)))),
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
            yield* batchUpdateUserStatus({ ids: [batchUserId], status: 'active' })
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
            yield* db.use((d) =>
              d.delete(auditLogs).where(eq(auditLogs.traceId, 'trace-users-session-test')),
            )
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

  it.effect('会话管理覆盖事务故障、列表查询次数、超长头截断与范围、自踢、跨用户拒绝', () => {
    const logs: AuditLogInput[] = []
    const redisLayer = redisLayerStub()
    const baseLayer = Layer.mergeAll(
      harness.dbLayer,
      redisLayer,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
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

          // 1. 一次目标范围校验、一次设备查询，不查 user_roles / roles
          const pgSpy = vi.spyOn(harness.pg, 'query')
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* listUserSessions(targetUserId)
              const queries = pgSpy.mock.calls.map(([q]) => String(q))
              assert.equal(queries.length, 2)
              assert.lengthOf(
                queries.filter((q) => /from "session"/i.test(q)),
                1,
              )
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
            roles: [
              {
                id: SEED_IDS.roleMember,
                code: 'member',
                permissions: ['user:read', 'user:write'],
                dataScope: 'SELF_ONLY',
                customDepartmentIds: [],
                scopeOverrides: [],
              },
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

          // 5. 会话吊销故障时 revokeUserSession / revokeAllUserSessions / resetUserPassword 均显式报错且不写假审计与登录日志
          const faultAuditLogs: AuditLogInput[] = []
          const beforeLogCount = (yield* db.use((d) =>
            d.select().from(loginLogs).where(eq(loginLogs.userId, targetUserId)),
          )).length
          const failingStore = SessionStoreService.of({
            ...sessionStore,
            revokeSessionById: () =>
              Effect.fail(
                appError('INTERNAL_SERVER_ERROR', undefined, { why: 'session-store-down' }),
              ),
            revokeUserSessions: () =>
              Effect.fail(
                appError('INTERNAL_SERVER_ERROR', undefined, { why: 'session-store-down' }),
              ),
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
          assert.isEmpty(
            yield* db.use((d) =>
              d.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, targetUserId)),
            ),
          )
          const [resetTarget] = yield* db.use((d) =>
            d
              .select({ mustChangePassword: users.mustChangePassword })
              .from(users)
              .where(eq(users.id, targetUserId)),
          )
          assert.isFalse(resetTarget?.mustChangePassword)
          // 停用与软删除同理，吊销失败时不能提交账号变更。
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
          const [unchanged] = yield* db.use((d) =>
            d
              .select({ status: users.status, deletedAt: users.deletedAt })
              .from(users)
              .where(eq(users.id, otherUserId)),
          )
          assert.deepStrictEqual(unchanged, { status: 'active', deletedAt: null })
          assert.isTrue(yield* sessionStore.hasActiveSession(otherSessId, otherUserId))
          assert.isEmpty(faultAuditLogs)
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
