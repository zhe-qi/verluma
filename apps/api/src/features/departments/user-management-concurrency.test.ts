import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import { Clock, Effect, Layer } from 'effect'

import { removeRole, updateRole } from '#features/roles/service'
import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  resetUserPassword,
  revokeUserSession,
  updateUser,
} from '#features/users/service'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { setUserDepartment } from '#shared/data-scope/strategy'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { postgresAuditLayer, whileWriterHoldsLock } from '#testing/postgres-lock'
import { auditLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import { AdminUserSchema } from '@verluma/contract'
import {
  accounts,
  auditLogs,
  departmentLeaders,
  departments,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'

import { removeDepartment, updateDepartment } from './service.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 多连接用户与角色管理', () => {
  it.effect('并发增量授权保留双方结果，软删在等待后观察新增引用，角色更新检测新增成员', () =>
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
            yield* insertTestUsers({
              id: limitedActorId,
              email: limitedActorId + '@example.test',
              username: limitedActorId.replaceAll('-', ''),
              name: '受限操作者',
              departmentId: deptId,
            })
            yield* db.use((d) =>
              d.insert(roles).values({
                id: writerRoleId,
                code: writerRoleId,
                name: '用户管理测试角色',
                dataScope: 'DEPT_ONLY',
                permissions: ['user:write'],
              }),
            )
            yield* db.use((d) =>
              d
                .insert(userRoles)
                .values({ userId: limitedActorId, roleId: writerRoleId, departmentId: deptId }),
            )
          }),
        ),
        () =>
          Effect.gen(function* () {
            const add = (roleId: string) =>
              assignUserRoles({ id: userId, addRoleIds: [roleId], removeRoleIds: [] })
            const last = AdminUserSchema.parse(yield* whileWriterHoldsLock(add(roleA), add(roleB)))
            assert.sameMembers(last.roleIds, [roleA, roleB])
            const stored = yield* db.use((d) =>
              d
                .select({ id: userRoles.roleId })
                .from(userRoles)
                .where(eq(userRoles.userId, userId)),
            )
            assert.sameMembers(
              stored.map(({ id }) => id),
              [roleA, roleB],
            )
            yield* assignUserRoles({ id: userId, addRoleIds: [], removeRoleIds: [roleA, roleB] })
            const assign = (roleId: string) =>
              assignUserRoles({
                id: userId,
                addRoleIds: [roleId],
                removeRoleIds: [roleId === roleA ? roleB : roleA],
              })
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
            const sessionStore = yield* SessionStoreService
            const expiresAt = Temporal.Instant.fromEpochMilliseconds(
              (yield* Clock.currentTimeMillis) + 60_000,
            )
            yield* sessionStore.seedSession({
              id: sessionId,
              userId,
              token: randomUUID(),
              expiresAt,
            })
            const revoked = yield* whileWriterHoldsLock(
              updateUser({ id: userId, departmentId: null }),
              Effect.flip(
                revokeUserSession({ id: userId, sessionId }).pipe(
                  Effect.provideService(CurrentActor, restricted!),
                ),
              ),
            )
            assert.equal(revoked.code, 'DATA_SCOPE_DENIED')
            const remaining = yield* sessionStore.findSessionById(sessionId)
            assert.equal(remaining?.session.id, sessionId)
            const moved = AdminUserSchema.parse(
              yield* updateUser({ id: userId, departmentId: deptId }),
            )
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
              assignUserRoles({ id: userId, addRoleIds: [], removeRoleIds: [roleB] }).pipe(
                Effect.asVoid,
              ),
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
              yield* updateRole({ id: writerRoleId, permissions: ['user:write'] })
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
              Effect.flip(updateDepartment({ id: deptId, leaderUserIds: [userId] })),
            )
            assert.equal(deletedLeader.code, 'NOT_FOUND')
            const leaders = yield* db.use((d) =>
              d.select().from(departmentLeaders).where(eq(departmentLeaders.departmentId, deptId)),
            )
            assert.isEmpty(leaders)
          }).pipe(Effect.provideService(CurrentActor, actor)),
        () =>
          db
            .withTransaction(
              Effect.gen(function* () {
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
        Layer.mergeAll(
          SessionStoreService.layer.pipe(Layer.provideMerge(DbService.layerPostgres(pgUrl!))),
          auditLayerStub(),
          AuthzService.layer,
        ),
      ),
    ),
  )
})

const setupDepartment = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const actor = yield* CurrentActor
  const id = randomUUID()
  const leaderId = randomUUID()
  yield* Effect.acquireRelease(
    db.withTransaction(
      Effect.gen(function* () {
        yield* db.use((d) => d.insert(departments).values({ id, code: id, name: 'v0' }))
        yield* insertTestUsers({
          id: leaderId,
          name: '候选人',
          username: leaderId.replaceAll('-', ''),
          departmentId: id,
        })
      }),
    ),
    () =>
      db
        .withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) => d.delete(users).where(eq(users.id, leaderId)))
            yield* db.use((d) => d.delete(departments).where(eq(departments.id, id)))
          }),
        )
        .pipe(Effect.orDie),
  )
  const logs = db.use((d) => d.select().from(auditLogs).where(eq(auditLogs.resourceId, id)))
  const current = db.use((d) => d.select().from(departments).where(eq(departments.id, id)))
  return { db, actor, id, leaderId, logs, current }
})

describe.skipIf(!pgUrl)('PostgreSQL 并发更新部门', () => {
  const testLayer = () =>
    Layer.merge(
      AuthzService.layer,
      SessionStoreService.layer.pipe(Layer.provideMerge(postgresAuditLayer(pgUrl!))),
    )

  it.effect('同一成员并发增加部门授权和扩大角色范围，两种提交顺序都不能生效', () =>
    Effect.gen(function* () {
      const { db, id: departmentId, leaderId: userId } = yield* setupDepartment()
      const roleId = randomUUID()
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(roles).values({
            id: roleId,
            code: roleId,
            name: '跨来源授权',
            permissions: ['user:read'],
          }),
        ),
        () => db.use((d) => d.delete(roles).where(eq(roles.id, roleId))).pipe(Effect.orDie),
      )
      yield* assignUserRoles({ id: userId, addRoleIds: [roleId], removeRoleIds: [] })
      const add = assignUserRoles({
        id: userId,
        departmentId,
        addRoleIds: [roleId],
        removeRoleIds: [],
      })
      const expand = updateRole({ id: roleId, dataScope: 'ALL' })
      const deniedEdit = yield* whileWriterHoldsLock(add, Effect.flip(expand))
      assert.equal(deniedEdit.code, 'UNPROCESSABLE_ENTITY')
      const bindings = db.use((d) =>
        d
          .select({ departmentId: userRoles.departmentId })
          .from(userRoles)
          .where(eq(userRoles.roleId, roleId)),
      )
      assert.sameMembers(
        (yield* bindings).map((row) => row.departmentId),
        [null, departmentId],
      )
      yield* assignUserRoles({ id: userId, departmentId, addRoleIds: [], removeRoleIds: [roleId] })
      const deniedGrant = yield* whileWriterHoldsLock(expand, Effect.flip(add))
      assert.equal(deniedGrant.code, 'FORBIDDEN')
      assert.deepEqual(yield* bindings, [{ departmentId: null }])
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  )

  it.effect('等待操作者调岗的用户和角色写入按锁后归属记录审计，保留原请求标识', () =>
    Effect.gen(function* () {
      const { db, actor, id, leaderId } = yield* setupDepartment()
      const next = yield* setupDepartment()
      const request = yield* CurrentRequestContext
      assert.isOk(request)
      const roleId = randomUUID()
      yield* Effect.acquireRelease(
        db.use((d) => d.insert(roles).values({ id: roleId, code: roleId, name: '测试角色' })),
        () => db.use((d) => d.delete(roles).where(eq(roles.id, roleId))).pipe(Effect.orDie),
      )
      yield* Effect.addFinalizer(() => setUserDepartment(actor.id, null).pipe(Effect.orDie))
      yield* whileWriterHoldsLock(
        updateUser({ id: actor.id, name: '调岗一', departmentId: id }),
        updateUser({ id: leaderId, name: '更新用户' }),
      )
      yield* whileWriterHoldsLock(
        updateUser({ id: actor.id, name: '调岗二', departmentId: next.id }),
        updateRole({ id: roleId, name: '更新角色' }),
      )
      const audit = yield* db.use((d) =>
        d
          .select()
          .from(auditLogs)
          .where(inArray(auditLogs.resourceId, [leaderId, roleId])),
      )
      assert.lengthOf(audit, 2)
      const source = { actorId: actor.id, traceId: request.traceId, userAgent: request.userAgent }
      assert.include(
        audit.find((entry) => entry.action === 'user:update'),
        {
          ...source,
          actorName: '调岗一',
          departmentId: id,
        },
      )
      assert.include(
        audit.find((entry) => entry.action === 'role:update'),
        {
          ...source,
          actorName: '调岗二',
          departmentId: next.id,
        },
      )
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  )

  it.effect('更换负责人、保留和清空负责人时，审计前值均与上次提交的版本一致', () =>
    Effect.gen(function* () {
      const { db, actor, id, leaderId, logs, current } = yield* setupDepartment()
      yield* db.use((d) =>
        d.update(users).set({ name: '锁后操作者' }).where(eq(users.id, actor.id)),
      )
      const next = yield* whileWriterHoldsLock(
        updateDepartment({ id, name: 'v1', leaderUserIds: [leaderId] }),
        updateDepartment({ id, name: 'v2' }),
      )
      assert.deepInclude(next, { name: 'v2', leaders: [{ id: leaderId, name: '候选人' }] })
      assert.include((yield* current)[0], { name: 'v2' })
      assert.deepEqual(
        yield* db.use((d) =>
          d.select().from(departmentLeaders).where(eq(departmentLeaders.departmentId, id)),
        ),
        [{ departmentId: id, userId: leaderId }],
      )
      const cleared = yield* whileWriterHoldsLock(
        updateDepartment({ id, name: 'v3', leaderUserIds: [actor.id, leaderId] }),
        updateDepartment({ id, name: 'v4', leaderUserIds: [] }),
      )
      assert.deepInclude(cleared, { name: 'v4', leaders: [] })
      const assigned = yield* whileWriterHoldsLock(
        updateDepartment({ id, name: 'v5' }),
        updateDepartment({ id, name: 'v6', leaderUserIds: [leaderId] }),
      )
      assert.deepInclude(assigned, { name: 'v6', leaders: [{ id: leaderId, name: '候选人' }] })
      const audits = yield* logs
      assert.lengthOf(audits, 6)
      const atVersion = (version: number) =>
        audits.find((entry) => entry.afterSnapshot?.name === 'v' + version)
      for (let i = 1; i <= 6; i++) {
        const entry = atVersion(i)
        assert.include(entry, {
          actorId: actor.id,
          actorName: '锁后操作者',
          action: 'department:update',
        })
        assert.equal(entry?.beforeSnapshot?.name, 'v' + (i - 1))
        if (i > 1) {
          assert.deepEqual(entry?.beforeSnapshot, atVersion(i - 1)?.afterSnapshot)
        }
      }
      assert.deepEqual(atVersion(6)?.afterSnapshot, assigned)
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  )

  it.effect('等待候选人调离、停用或操作者角色范围收窄后拒绝设置负责人，部门和审计均不变', () =>
    Effect.gen(function* () {
      const { db, id, leaderId, logs, current } = yield* setupDepartment()
      const userId = randomUUID()
      const roleId = randomUUID()
      yield* Effect.acquireRelease(
        insertTestUsers({ id: userId, username: userId, name: '部门管理员', departmentId: id }),
        () => db.use((d) => d.delete(users).where(eq(users.id, userId))).pipe(Effect.orDie),
      )
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(roles).values({
            id: roleId,
            code: roleId,
            name: '部门管理',
            dataScope: 'DEPT_ONLY',
            permissions: ['department:write'],
          }),
        ),
        () => db.use((d) => d.delete(roles).where(eq(roles.id, roleId))).pipe(Effect.orDie),
      )
      yield* db.use((d) => d.insert(userRoles).values({ userId, roleId, departmentId: id }))
      const restricted = yield* loadPrincipalFromDb(userId)
      assert.isOk(restricted)
      const assign = updateDepartment({ id, leaderUserIds: [leaderId] })
      const moved = yield* whileWriterHoldsLock(
        updateUser({ id: leaderId, departmentId: null }),
        Effect.flip(assign.pipe(Effect.provideService(CurrentActor, restricted))),
      )
      assert.include(moved, { status: 403, code: 'DATA_SCOPE_DENIED' })
      const disabled = yield* whileWriterHoldsLock(
        updateUser({ id: leaderId, status: 'disabled' }),
        Effect.flip(assign),
      )
      assert.include(disabled, { status: 404, code: 'NOT_FOUND' })
      // 角色更新先锁成员再变更单项覆盖，已排队的部门编辑必须在锁内看到收窄后的范围。
      const narrowed = yield* whileWriterHoldsLock(
        updateRole({
          id: roleId,
          scopeOverrides: [
            { permission: 'department:write', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
          ],
        }),
        Effect.flip(
          updateDepartment({ id, name: '不可写' }).pipe(
            Effect.provideService(CurrentActor, restricted),
          ),
        ),
      )
      assert.include(narrowed, { status: 403, code: 'DATA_SCOPE_DENIED' })
      yield* updateRole({ id: roleId, scopeOverrides: [] })
      const hidden = yield* whileWriterHoldsLock(
        db.use((d) => d.update(roles).set({ dataScope: 'SELF_ONLY' }).where(eq(roles.id, roleId))),
        Effect.flip(
          updateDepartment({ id, leaderUserIds: [randomUUID()] }).pipe(
            Effect.provideService(CurrentActor, restricted),
          ),
        ),
      )
      assert.include(hidden, { status: 403, code: 'DATA_SCOPE_DENIED' })
      assert.include((yield* current)[0], { name: 'v0' })
      assert.isEmpty(
        yield* db.use((d) =>
          d.select().from(departmentLeaders).where(eq(departmentLeaders.departmentId, id)),
        ),
      )
      assert.isEmpty(yield* logs)
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  )

  it.effect('等待操作者或候选人时不占用部门锁，并发删除后更新返回 404', () =>
    Effect.gen(function* () {
      const { db, actor, id, leaderId, logs, current } = yield* setupDepartment()
      for (const userId of [actor.id, leaderId]) {
        const result = yield* whileWriterHoldsLock(
          db.use((d) =>
            d.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update'),
          ),
          updateDepartment({ id, leaderUserIds: userId === actor.id ? [] : [leaderId] }),
          // 若等待方已先拿到部门锁，这一步会立即失败，无需等 PG 检测死锁。
          db.use((d) =>
            d
              .select({ id: departments.id })
              .from(departments)
              .where(eq(departments.id, id))
              .for('update', { noWait: true }),
          ),
        )
        assert.deepEqual(
          result.leaders.map(({ id }) => id),
          userId === actor.id ? [] : [leaderId],
        )
      }
      yield* updateUser({ id: leaderId, departmentId: null })
      const removed = yield* whileWriterHoldsLock(
        removeDepartment(id),
        Effect.flip(updateDepartment({ id, name: '并发更新' })),
      )
      assert.include(removed, { status: 404, code: 'NOT_FOUND' })
      const [row] = yield* current
      assert.exists(row?.deletedAt)
      assert.equal(row.name, 'v0')
      assert.sameMembers(
        (yield* logs).map((entry) => entry.action),
        ['department:update', 'department:update', 'department:delete'],
      )
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  )
})
