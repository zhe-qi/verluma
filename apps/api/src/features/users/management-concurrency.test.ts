import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, inArray, sql } from 'drizzle-orm'
import { Clock, Deferred, Effect, Fiber, Layer } from 'effect'

import { removeDepartment, updateDepartment } from '#features/departments/service'
import { removeRole, updateRole } from '#features/roles/service'
import { revokeOnlineSession } from '#features/sessions/service'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { auditLayerStub } from '#testing/stubs/index'
import { instantToDate } from '@verluma/db/columns'
import { accounts, departments, roles, sessions, userRoles, users } from '@verluma/db/schema'

import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  resetUserPassword,
  updateUser,
} from './service.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

// 两条业务连接分别持锁和等待，用 PG 锁表确认等待已经发生后才提交持锁事务。
const whileWriterHoldsLock = Effect.fnUntraced(function* <A, E, R, B, F, S>(
  writer: Effect.Effect<A, E, R>,
  reader: Effect.Effect<B, F, S>,
) {
  const db = yield* DbService
  const start = yield* Deferred.make<void>()
  const pid = yield* Deferred.make<number>()
  const waiter = yield* Effect.forkChild(
    db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db.executeRows<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
        yield* Deferred.succeed(pid, row!.pid)
        yield* Deferred.await(start)
        return yield* reader
      }),
    ),
  )
  const waiterPid = yield* Deferred.await(pid)
  yield* db.withTransaction(
    Effect.gen(function* () {
      yield* writer
      yield* Deferred.succeed(start, undefined)
      for (let attempt = 0; attempt < 100; attempt++) {
        const [lock] = yield* db.executeRows<{ blocked: boolean }>(
          sql`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${waiterPid})) AS blocked`,
        )
        if (lock?.blocked) {
          return
        }
        yield* db.executeRows(sql`SELECT pg_sleep(0.01)`)
      }
      return yield* Effect.die(new Error('等待方未进入预期的数据库行锁等待'))
    }),
  )
  return yield* Fiber.join(waiter)
})

describe.skipIf(!pgUrl)('PostgreSQL 多连接用户与角色管理', () => {
  it.effect('并发全量覆盖保留最后一次结果，软删在等待后观察新增引用，角色更新检测新增成员', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actorId = randomUUID()
      const userId = randomUUID()
      const limitedActorId = randomUUID()
      const writerRoleId = randomUUID()
      const deptId = randomUUID()
      const sessionId = randomUUID()
      const roleA = randomUUID()
      const roleB = randomUUID()
      const actor: AuthenticatedUser = {
        id: actorId,
        name: '测试管理员',
        email: actorId + '@example.test',
        departmentId: null,
        isSuperAdmin: true,
        isDisabled: false,
        dataScope: 'ALL',
        visibleDepartmentIds: [],
        roles: [],
      }
      yield* Effect.acquireUseRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(users).values(
                [actorId, userId].map((id) => ({
                  id,
                  email: id + '@example.test',
                  username: id.replaceAll('-', ''),
                  name: '锁测试',
                  isSuperAdmin: id === actorId,
                })),
              ),
            )
            yield* db.use((d) =>
              d.insert(roles).values(
                [roleA, roleB].map((id) => ({
                  id,
                  code: id,
                  name: '测试角色',
                  dataScope: 'SELF_ONLY' as const,
                })),
              ),
            )
            yield* db.use((d) =>
              d
                .insert(departments)
                .values({ id: deptId, code: deptId, name: '测试部门', ancestors: '/' }),
            )
            yield* db.use((d) =>
              d.insert(users).values({
                id: limitedActorId,
                email: limitedActorId + '@example.test',
                username: limitedActorId.replaceAll('-', ''),
                name: '受限操作者',
                departmentId: deptId,
              }),
            )
            yield* db.use((d) =>
              d.insert(roles).values({
                id: writerRoleId,
                code: writerRoleId,
                name: '用户管理测试角色',
                dataScope: 'DEPT_ONLY',
                permissions: ['user:write', 'session:revoke'],
              }),
            )
            yield* db.use((d) =>
              d.insert(userRoles).values({ userId: limitedActorId, roleId: writerRoleId }),
            )
          }),
        ),
        () =>
          Effect.gen(function* () {
            const assign = (roleId: string) => assignUserRoles({ id: userId, roleIds: [roleId] })
            const last = yield* whileWriterHoldsLock(assign(roleA), assign(roleB))
            assert.deepStrictEqual(last.roleIds, [roleB])
            const stored = yield* db.use((d) =>
              d
                .select({ id: userRoles.roleId })
                .from(userRoles)
                .where(eq(userRoles.userId, userId)),
            )
            assert.deepStrictEqual(stored, [{ id: roleB }])
            const roleDeletion = yield* whileWriterHoldsLock(
              assign(roleA),
              Effect.flip(removeRole(roleA)),
            )
            assert.equal(roleDeletion.code, 'DEPENDENCY_IN_USE')
            const roleUpdate = yield* whileWriterHoldsLock(
              assign(roleB),
              Effect.flip(updateRole({ id: roleB, dataScope: 'DEPT_ONLY' })),
            )
            assert.equal(roleUpdate.code, 'OPTIMISTIC_LOCK_CONFLICT')
            const deptDeletion = yield* whileWriterHoldsLock(
              updateUser({ id: userId, departmentId: deptId }),
              Effect.flip(removeDepartment(deptId)),
            )
            assert.equal(deptDeletion.code, 'DEPENDENCY_IN_USE')
            const restricted = yield* loadPrincipalFromDb(limitedActorId)
            assert.isNotNull(restricted)
            const expiresAt = instantToDate(
              Temporal.Instant.fromEpochMilliseconds((yield* Clock.currentTimeMillis) + 60_000),
            )
            yield* db.use((d) =>
              d.insert(sessions).values({ id: sessionId, userId, token: randomUUID(), expiresAt }),
            )
            const revoked = yield* whileWriterHoldsLock(
              updateUser({ id: userId, departmentId: null }),
              Effect.flip(
                revokeOnlineSession(sessionId).pipe(
                  Effect.provideService(CurrentActor, restricted!),
                ),
              ),
            )
            assert.equal(revoked.code, 'DATA_SCOPE_DENIED')
            const remaining = yield* db.use((d) =>
              d.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)),
            )
            assert.deepStrictEqual(remaining, [{ id: sessionId }])
            const moved = yield* updateUser({ id: userId, departmentId: deptId })
            assert.equal(moved.departmentId, deptId)
            assert.equal(moved.departmentCode, deptId)
            assert.equal(moved.departmentName, '测试部门')
            assert.deepStrictEqual(moved.roleIds, [roleB])
            assert.deepStrictEqual(moved.roleCodes, [roleB])
            yield* updateRole({ id: roleB, permissions: ['audit:read'] })
            const guardedWrites = [
              updateUser({ id: userId, name: '受保护用户' }).pipe(Effect.asVoid),
              batchRemoveUsers({ ids: [userId] }).pipe(Effect.asVoid),
              batchUpdateUserStatus({ ids: [userId], status: 'disabled' }).pipe(Effect.asVoid),
              assignUserRoles({ id: userId, roleIds: [] }).pipe(Effect.asVoid),
            ]
            for (const write of guardedWrites) {
              yield* assign(roleA)
              const denied = yield* whileWriterHoldsLock(
                assign(roleB),
                Effect.flip(write.pipe(Effect.provideService(CurrentActor, restricted!))),
              )
              assert.equal(denied.code, 'FORBIDDEN')
            }
            // 先提交操作者撤权，随后被行锁阻塞的写操作须按新权限拒绝。
            yield* assign(roleA)
            const passwordBefore = yield* db.use((d) =>
              d
                .select({ password: accounts.password })
                .from(accounts)
                .where(eq(accounts.userId, userId)),
            )
            const sensitiveWrites = [
              assign(roleB).pipe(Effect.asVoid),
              resetUserPassword({
                id: userId,
                newPassword: 'Test-password-123',
                mustChangePassword: true,
              }).pipe(Effect.asVoid),
              batchUpdateUserStatus({ ids: [userId], status: 'disabled' }).pipe(Effect.asVoid),
            ]
            for (const write of sensitiveWrites) {
              yield* updateRole({ id: writerRoleId, permissions: ['user:write', 'session:revoke'] })
              const denied = yield* whileWriterHoldsLock(
                updateRole({ id: writerRoleId, permissions: [] }),
                Effect.flip(write.pipe(Effect.provideService(CurrentActor, restricted!))),
              )
              assert.include(denied, { code: 'FORBIDDEN', status: 403 })
              const binding = yield* db.use((d) =>
                d
                  .select({ roleId: userRoles.roleId })
                  .from(userRoles)
                  .where(eq(userRoles.userId, userId)),
              )
              const passwordAfter = yield* db.use((d) =>
                d
                  .select({ password: accounts.password })
                  .from(accounts)
                  .where(eq(accounts.userId, userId)),
              )
              const [target] = yield* db.use((d) =>
                d
                  .select({ status: users.status, mustChangePassword: users.mustChangePassword })
                  .from(users)
                  .where(eq(users.id, userId)),
              )
              assert.deepEqual(binding, [{ roleId: roleA }])
              assert.deepEqual(passwordAfter, passwordBefore)
              assert.deepEqual(target, { status: 'active', mustChangePassword: false })
            }

            const deletedLeader = yield* whileWriterHoldsLock(
              batchRemoveUsers({ ids: [userId] }),
              Effect.flip(updateDepartment({ id: deptId, leaderUserId: userId })),
            )
            assert.equal(deletedLeader.code, 'NOT_FOUND')
            const [department] = yield* db.use((d) =>
              d
                .select({ leader: departments.leaderUserId })
                .from(departments)
                .where(eq(departments.id, deptId)),
            )
            assert.isNull(department?.leader)
          }).pipe(Effect.provideService(CurrentActor, actor)),
        () =>
          db
            .withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) => d.delete(sessions).where(eq(sessions.id, sessionId)))
                yield* db.use((d) =>
                  d.delete(userRoles).where(inArray(userRoles.userId, [userId, limitedActorId])),
                )
                yield* db.use((d) => d.delete(accounts).where(eq(accounts.userId, userId)))
                yield* db.use((d) =>
                  d.delete(users).where(inArray(users.id, [actorId, userId, limitedActorId])),
                )
                yield* db.use((d) =>
                  d.delete(roles).where(inArray(roles.id, [roleA, roleB, writerRoleId])),
                )
                yield* db.use((d) => d.delete(departments).where(eq(departments.id, deptId)))
              }),
            )
            .pipe(Effect.orDie),
      )
    }).pipe(
      Effect.provide(
        Layer.mergeAll(DbService.layerPostgres(pgUrl!), auditLayerStub(), AuthzService.layer),
      ),
    ),
  )
})
