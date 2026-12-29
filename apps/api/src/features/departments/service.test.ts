import { randomBytes, randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { beforeAll, describe, expect, vi } from 'vitest'

import { listUsers } from '#features/users/service'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { type AppError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { ListDepartmentsInputSchema, ListDepartmentsOutputSchema } from '@verluma/contract'
import { departments, userDepartments } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { findDepartmentForShareRepo } from './repo.ts'
import { departmentScopeStrategy } from './scope-strategy.ts'
import {
  createDepartment,
  listDepartmentLevel,
  listDepartments,
  updateDepartment,
} from './service.ts'

function makeActor(): AuthenticatedUser {
  return {
    id: SEED_IDS.userSuperAdmin,
    email: 'admin@verluma.dev',
    name: '系统超管',
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    roles: [],
  }
}

function extractErrorCode<A>(exit: Exit.Exit<A, unknown>): string | null {
  if (Exit.isSuccess(exit)) {
    return null
  }
  return (Cause.squash(exit.cause) as AppError).code
}

function makeInput(parentId: string) {
  return {
    parentId,
    code: `D${randomBytes(4).toString('hex')}`,
    name: '测试子部门',
    sortOrder: 0,
    status: 'active' as const,
  }
}

async function runCreateDepartment(harness: PgliteTestHarness, parentId: string) {
  return Effect.runPromiseExit(
    createDepartment(makeInput(parentId)).pipe(
      Effect.provideService(CurrentActor, makeActor()),
      Effect.provide(Layer.mergeAll(harness.dbLayer, auditLayerStub(), AuthzService.layer)),
    ),
  )
}

describe('组织部门服务', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })
  beforeAll(async () => {
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  it.effect('相同长路径和排序号的部门可逐页取全，末页没有续查游标', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          // 27 段祖先路径共 999 字符，正好落在契约 ancestors 的 1000 字符上限内。
          const longPath = Array.from({ length: 27 }, () => '/' + randomUUID()).join('')
          yield* db.use((d) =>
            d.insert(departments).values(
              ['A', 'B', 'C', 'D'].map((suffix) => ({
                code: `PAGE_${suffix}`,
                name: '分页样本',
                ancestors: longPath,
                sortOrder: 7,
              })),
            ),
          )
          const keyword = '分页样本'
          const first = yield* listDepartments({ keyword, limit: 2 })
          assert.isTrue(ListDepartmentsOutputSchema.safeParse(first).success)
          assert.lengthOf(first.items, 2)
          assert.isDefined(first.nextCursor)
          const nextPage = ListDepartmentsInputSchema.parse({
            keyword,
            limit: 2,
            cursor: first.nextCursor,
          })
          const last = yield* listDepartments(nextPage)
          assert.lengthOf(last.items, 2)
          assert.isUndefined(last.nextCursor)
          const all = yield* listDepartments({ keyword })
          assert.deepEqual([...first.items, ...last.items], all.items)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer), Effect.provideService(CurrentActor, makeActor())),
  )

  it.effect('按任职筛选和排除成员，部门内各计一次，总数按用户去重', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { userMember, deptRd, deptOps } = SEED_IDS
          yield* db.use((d) =>
            d
              .insert(userDepartments)
              .values({ userId: userMember, departmentId: deptOps, isPrimary: false }),
          )
          const filter = { page: 1, pageSize: 10, sortBy: 'createdAt', sortOrder: 'desc' } as const
          const included = yield* listUsers({ ...filter, departmentId: deptOps })
          assert.deepEqual(
            included.items.map(({ id }) => id),
            [userMember],
          )
          assert.equal(included.items[0]?.departmentId, deptRd)
          for (const excludeDepartmentId of [deptRd, deptOps]) {
            const excluded = yield* listUsers({ ...filter, excludeDepartmentId })
            assert.isFalse(excluded.items.some(({ id }) => id === userMember))
          }
          const both = yield* listUsers({
            ...filter,
            departmentId: deptRd,
            excludeDepartmentId: deptOps,
          })
          assert.equal(both.pagination.total, 0)
          const counted = yield* departmentScopeStrategy.countMembers({ kind: 'ALL' })
          assert.deepEqual(
            counted.map(({ key, count, total }) => [key, count, total]),
            [
              [SEED_IDS.deptHq, 1, 2],
              [deptRd, 1, 2],
              [deptOps, 1, 2],
            ],
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, makeActor()),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
  )

  it.effect('多人负责人不会拆成多个部门，缺失候选人不覆盖原绑定，空数组清空', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { userMember, userSuperAdmin, deptHq } = SEED_IDS
          const created = yield* createDepartment({
            ...makeInput(deptHq),
            leaderUserIds: [userMember, userSuperAdmin],
          })
          assert.deepEqual(
            created.leaders.map(({ id }) => id),
            [userSuperAdmin, userMember],
          )
          const updated = yield* updateDepartment({ id: created.id, name: '多人部门' })
          assert.deepEqual(updated.leaders, created.leaders)
          const failed = yield* Effect.flip(
            updateDepartment({ id: created.id, leaderUserIds: [userMember, randomUUID()] }),
          )
          assert.equal(failed.code, 'NOT_FOUND')
          const page = yield* listDepartments({ keyword: '多人部门', limit: 1 })
          assert.deepEqual(page.items, [updated])
          assert.isUndefined(page.nextCursor)
          const cleared = yield* updateDepartment({ id: created.id, leaderUserIds: [] })
          assert.isEmpty(cleared.leaders)
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, makeActor()),
        Effect.provide(Layer.mergeAll(harness.dbLayer, auditLayerStub(), AuthzService.layer)),
      ),
  )

  it.effect('按层查询直属部门，忽略已删除子部门并遵守负责人信息的数据范围', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const { deptHq, deptRd, deptRdBackend, deptRdFrontend, deptRdQa } = SEED_IDS
      const deletedAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      yield* db.use((d) =>
        d.insert(departments).values({
          parentId: deptRdBackend,
          code: 'DELETED_CHILD',
          name: '已删除的子部门',
          ancestors: `/${deptHq}/${deptRd}/${deptRdBackend}`,
          status: 'active',
          deletedAt,
        }),
      )

      const roots = yield* listDepartmentLevel({})
      assert.deepEqual(
        roots.items.map(({ id, hasChildren, leaders }) => [id, hasChildren, leaders]),
        [[deptHq, true, [{ id: SEED_IDS.userSuperAdmin, name: '系统超管' }]]],
      )

      const level = yield* listDepartmentLevel({ parentId: deptHq })
      assert.isTrue(level.items.every((item) => item.parentId === deptHq))
      assert.isTrue(level.items.find((item) => item.id === deptRd)?.hasChildren)

      const groups = yield* listDepartmentLevel({ parentId: deptRd })
      assert.deepEqual(
        groups.items.map(({ id, hasChildren }) => [id, hasChildren]),
        [
          [deptRdBackend, false],
          [deptRdFrontend, false],
          [deptRdQa, false],
        ],
      )
      const deletedChildren = yield* listDepartmentLevel({ parentId: deptRdBackend })
      assert.isEmpty(deletedChildren.items)

      const restrictedRoots = yield* listDepartmentLevel({}).pipe(
        Effect.provideService(CurrentActor, {
          ...makeActor(),
          isSuperAdmin: false,
          roles: [
            {
              id: SEED_IDS.roleDeptManager,
              code: 'manager',
              permissions: ['department:read'],
              dataScope: 'DEPT_ONLY',
              departmentId: deptRd,
              customDepartmentIds: [],
              scopeOverrides: [],
            },
          ],
          departmentId: deptRd,
          departmentIds: [deptRd],
        }),
      )
      assert.deepEqual(
        restrictedRoots.items.map(({ id, hasChildren, leaders }) => [id, hasChildren, leaders]),
        [[deptHq, true, []]],
      )
    }).pipe(Effect.provide(harness.dbLayer), Effect.provideService(CurrentActor, makeActor())),
  )

  it.effect('按层查询将可选条数下推到排序后的 SQL，省略时仍返回完整直属部门', () =>
    Effect.gen(function* () {
      const query = vi.spyOn(harness.pg, 'query')
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
      const input = { parentId: SEED_IDS.deptRd }
      const full = yield* listDepartmentLevel(input)
      assert.isAbove(full.items.length, 1)
      assert.notMatch(
        query.mock.calls.find(([sql]) => sql.includes('child_department'))?.[0] ?? '',
        /limit/i,
      )
      query.mockClear()
      const limited = yield* listDepartmentLevel({ ...input, limit: 1 })
      assert.deepEqual(limited.items, full.items.slice(0, 1))
      const [statement, params] = query.mock.calls.find(([sql]) =>
        sql.includes('child_department'),
      )!
      assert.match(statement, /order by .+ limit \$\d+/i)
      assert.deepEqual(params, [SEED_IDS.deptRd, 1])
    }).pipe(
      Effect.scoped,
      Effect.provide(harness.dbLayer),
      Effect.provideService(CurrentActor, makeActor()),
    ),
  )

  it('父部门不存在时在事务内显式返回 NOT_FOUND', async () => {
    const exit = await runCreateDepartment(harness, randomUUID())
    expect(extractErrorCode(exit)).toBe('NOT_FOUND')
  })

  it('父部门已软删除时加锁校验返回 NOT_FOUND，禁止创建孤儿部门', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const parentId = randomUUID()
    await pgDb.insert(departments).values({
      id: parentId,
      code: `P${randomBytes(4).toString('hex')}`,
      name: '已软删父部门',
      ancestors: '/',
      sortOrder: 0,
      status: 'active',
    })
    const deletedAt = Temporal.Instant.fromEpochMilliseconds(
      await Effect.runPromise(Clock.currentTimeMillis),
    )
    await pgDb.update(departments).set({ deletedAt }).where(eq(departments.id, parentId))

    const exit = await runCreateDepartment(harness, parentId)
    expect(extractErrorCode(exit)).toBe('NOT_FOUND')

    const children = await pgDb
      .select({ id: departments.id })
      .from(departments)
      .where(eq(departments.parentId, parentId))
    expect(children).toHaveLength(0)
  })

  it('第 28 个祖先使路径超出契约时，创建失败且不会留下子部门', async () => {
    const db = drizzle({ client: harness.pg })
    const [parent] = await db
      .insert(departments)
      .values({
        code: 'PATH_LIMIT',
        name: '边界部门',
        ancestors: Array.from({ length: 27 }, () => '/' + randomUUID()).join(''),
      })
      .returning()
    const exit = await runCreateDepartment(harness, parent!.id)
    expect(extractErrorCode(exit)).toBe('UNPROCESSABLE_ENTITY')
    expect(
      await db.select().from(departments).where(eq(departments.parentId, parent!.id)),
    ).toHaveLength(0)
  })

  it('事务内父部门查询实际使用 FOR SHARE 行锁', async () => {
    using query = vi.spyOn(harness.pg, 'query')
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.withTransaction(
          findDepartmentForShareRepo('0195b4e2-0000-7000-8000-000000000001'),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
    )
    expect(
      query.mock.calls.some(([statement]) => /from "departments".*for share/i.test(statement)),
    ).toBe(true)
  })

  it('父部门有效时通过加锁查询读取并成功创建子部门', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const parentId = randomUUID()
    await pgDb.insert(departments).values({
      id: parentId,
      code: `P${randomBytes(4).toString('hex')}`,
      name: '有效父部门',
      ancestors: '/',
      sortOrder: 0,
      status: 'active',
    })

    const exit = await runCreateDepartment(harness, parentId)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) {
      return
    }
    expect(exit.value.parentId).toBe(parentId)
    expect(exit.value.ancestors).toBe(`/${parentId}`)
  })
})
