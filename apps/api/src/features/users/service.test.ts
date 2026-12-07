import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { setUserDepartment } from '#shared/scope-strategy'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { listUsers } from './service.ts'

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
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(() => harness.close())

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
})
