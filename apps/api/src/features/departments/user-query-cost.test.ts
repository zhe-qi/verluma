import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { listUsers, updateUser } from '#features/users/service'
import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { loadRoleDepartmentIds } from '#shared/data-scope/strategy'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import { AdminUserSchema } from '@verluma/contract'
import { departments, roleDepartments, userRoles } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '测试管理员',
  email: 'admin@example.test',
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: null,
  roles: [],
}

describe('用户查询成本（PGlite）', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(() => harness.close())

  it.effect('多个角色共享部门时只查询一次，并排除软删除部门', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { roleMember, roleDeptManager, deptRd, deptOps } = SEED_IDS
          const now = yield* currentInstant
          yield* db.use((d) =>
            d.update(departments).set({ deletedAt: now }).where(eq(departments.id, deptOps)),
          )
          yield* db.use((d) =>
            d.insert(roleDepartments).values([
              { roleId: roleMember, departmentId: deptRd },
              { roleId: roleDeptManager, departmentId: deptRd },
              { roleId: roleMember, departmentId: deptOps },
            ]),
          )

          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          assert.equal((yield* loadRoleDepartmentIds([])).size, 0)
          assert.lengthOf(query.mock.calls, 0)
          const grouped = yield* loadRoleDepartmentIds([roleMember, roleDeptManager, roleMember])
          assert.deepEqual(grouped.get(roleMember), [deptRd])
          assert.deepEqual(grouped.get(roleDeptManager), [deptRd])
          assert.lengthOf(query.mock.calls, 1)
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('同一页从 1 名成员增至 20 名后，角色完整且 SQL 次数保持不变', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          const input = {
            departmentId: SEED_IDS.deptRd,
            page: 1,
            pageSize: 20,
            sortBy: 'createdAt',
            sortOrder: 'desc',
          } as const
          const first = yield* listUsers(input)
          assert.deepEqual(
            first.items.map((user) => user.id),
            [SEED_IDS.userMember],
          )
          assert.deepEqual(first.items[0]?.roleIds, [SEED_IDS.roleMember])
          const baseline = query.mock.calls.length
          assert.isAbove(baseline, 0)

          const members = yield* insertTestUsers(
            Array.from({ length: 19 }, (_, i) => ({
              name: `成员${i}`,
              email: `member-${i}@example.test`,
              username: `query-member-${i}`,
              departmentId: SEED_IDS.deptRd,
            })),
          )
          yield* db.use((d) =>
            d
              .insert(userRoles)
              .values(members.map(({ id }) => ({ userId: id, roleId: SEED_IDS.roleMember }))),
          )
          query.mockClear()
          const page = yield* listUsers(input)
          assert.lengthOf(page.items, 20)
          for (const user of page.items) {
            assert.deepEqual(user.roleIds, [SEED_IDS.roleMember])
          }
          assert.equal(query.mock.calls.length, baseline)
        }).pipe(Effect.scoped),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
  )

  it.effect('更新后的响应和审计共享详情，写入后不再单独读取用户或角色', () => {
    const audit: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          const updated = AdminUserSchema.parse(
            yield* updateUser({ id: SEED_IDS.userMember, name: '新名称' }),
          )
          assert.equal(updated.name, '新名称')
          assert.equal(updated.departmentId, SEED_IDS.deptRd)
          assert.deepEqual(updated.roleIds, [SEED_IDS.roleMember])
          assert.lengthOf(audit, 1)
          assert.deepEqual(audit[0]?.afterSnapshot, updated)
          assert.notEqual(audit[0]?.beforeSnapshot?.name, updated.name)

          const statements = query.mock.calls.map(([sql]) => sql)
          const write = statements.findIndex((sql) => /\bupdate\s+"user"/i.test(sql))
          assert.isAtLeast(write, 0)
          assert.deepEqual(
            statements
              .slice(write + 1)
              .filter((sql) =>
                /\b(?:from|join)\s+"(?:user|user_roles|roles|departments)"/i.test(sql),
              ),
            [],
          )
        }).pipe(Effect.scoped),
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
})
