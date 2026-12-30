import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { buildPrincipalCacheKey, RedisService } from '#infra/redis.layer'
import { setUserDepartment, setUserDepartments } from '#shared/data-scope/strategy'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { departments, roleDepartments, roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { currentInstant } from './current-instant.ts'
import { authorizeAction } from './data-scope/access.ts'
import {
  evaluateGrantAuthority,
  explainScopeGrants,
  prepareGrantActor,
  resolveActionAuthority,
  resolveDataScope,
} from './data-scope/plan.ts'
import { appError, type AppError } from './errors.ts'
import { loadPrincipalFromDb } from './principal-loader.ts'
import { CurrentRequestContext, type RequestContext } from './request-context.ts'

const MEMBER_USER_ID = SEED_IDS.userMember

function extractErrorCode<A>(exit: Exit.Exit<A, AppError>): string | null {
  if (Exit.isSuccess(exit)) {
    return null
  }
  return (Cause.squash(exit.cause) as AppError).code
}

describe('PG 权限主体与可拓展 authorizeAction 守卫', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('Redis 版本递增失败时读路径暂命中旧缓存，版本号递增成功后立即回源 PG 返回 403', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const db = yield* DbService
      let attempts = 0
      const faultyRedis = RedisService.of({
        ...redis,
        bumpUserAuthzVersion: (userId) =>
          Effect.suspend(() => {
            attempts += 1
            return attempts === 1
              ? Effect.fail(appError('INTERNAL_SERVER_ERROR'))
              : redis.bumpUserAuthzVersion(userId)
          }),
      })
      return yield* Effect.gen(function* () {
        const authz = yield* AuthzService
        const warm = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.isNotNull(warm)
        yield* authz.authorize({
          principal: warm!,
          action: 'dict:read',
          resource: GLOBAL_RESOURCE,
        })
        const raw = JSON.stringify(warm)

        yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, MEMBER_USER_ID)))
            yield* db.onAfterCommit(authz.invalidateUserCache(MEMBER_USER_ID))
          }),
        )
        assert.strictEqual(attempts, 1)
        assert.strictEqual((yield* redis.getPrincipalCache(MEMBER_USER_ID)).raw, raw)
        const cachedPrincipal = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.isNotNull(cachedPrincipal)
        yield* authz.authorize({
          principal: cachedPrincipal!,
          action: 'dict:read',
          resource: GLOBAL_RESOURCE,
        })

        assert.strictEqual(yield* authz.invalidateUserCache(MEMBER_USER_ID), 1)
        const freshPrincipal = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.isNotNull(freshPrincipal)
        const result = yield* Effect.flip(
          authz.authorize({
            principal: freshPrincipal!,
            action: 'dict:read',
            resource: GLOBAL_RESOURCE,
          }),
        )
        assert.strictEqual(result.code, 'FORBIDDEN')
        assert.strictEqual(result.status, 403)
      }).pipe(
        Effect.ensuring(
          db
            .use((d) =>
              d
                .insert(userRoles)
                .values({ userId: MEMBER_USER_ID, roleId: SEED_IDS.roleMember })
                .onConflictDoNothing(),
            )
            .pipe(Effect.orDie),
        ),
        Effect.provide(AuthzService.layer),
        Effect.provideService(RedisService, faultyRedis),
      )
    }).pipe(Effect.provide(Layer.mergeAll(harness.dbLayer, redisLayerStub()))),
  )

  it.effect('同用户的每次请求独立回源，首个调用者被中断不影响其余请求', () =>
    Effect.gen(function* () {
      const realDb = yield* DbService
      let dbUseCalls = 0
      const firstQueryEntered = yield* Deferred.make<void>()
      const releaseFirstQuery = yield* Deferred.make<void>()

      const gatedDb = DbService.of({
        ...realDb,
        use: (fn) =>
          Effect.gen(function* () {
            dbUseCalls += 1
            const callNo = dbUseCalls
            if (callNo === 1) {
              yield* Deferred.succeed(firstQueryEntered, undefined)
              yield* Deferred.await(releaseFirstQuery)
            }
            return yield* realDb.use(fn)
          }),
      })

      const scopedLayer = Layer.mergeAll(Layer.succeed(DbService, gatedDb), redisLayerStub())

      return yield* Effect.gen(function* () {
        // 并发发起 3 个同用户冷加载：首请求作为 leader 进入 PG 后被门控暂停
        const leaderFiber = yield* Effect.forkChild(loadPrincipalFromDb(MEMBER_USER_ID))
        yield* Deferred.await(firstQueryEntered)

        const follower1 = yield* Effect.forkChild(loadPrincipalFromDb(MEMBER_USER_ID), {
          startImmediately: true,
        })
        const follower2 = yield* Effect.forkChild(loadPrincipalFromDb(MEMBER_USER_ID), {
          startImmediately: true,
        })

        // 模拟首个 HTTP 请求提前断开（中断 leader），后台回源不应被连带取消
        yield* Fiber.interrupt(leaderFiber)
        yield* Deferred.succeed(releaseFirstQuery, undefined)

        const [p1, p2] = yield* Effect.all([Fiber.join(follower1), Fiber.join(follower2)], {
          concurrency: 2,
        })
        assert.strictEqual(p1?.email, 'member@verluma.dev')
        assert.strictEqual(p2?.email, 'member@verluma.dev')
        assert.strictEqual(dbUseCalls, 3)
      }).pipe(Effect.provide(scopedLayer))
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('旧缓存回源一次并覆盖，命中版本化缓存免查 PG，失效版本号后重新回源', () =>
    Effect.gen(function* () {
      const realDb = yield* DbService
      let dbUseCalls = 0
      const countingDb = DbService.of({
        ...realDb,
        use: (fn) =>
          Effect.gen(function* () {
            dbUseCalls += 1
            return yield* realDb.use(fn)
          }),
      })
      const redisLayer = redisLayerStub()
      const testLayer = Layer.mergeAll(
        Layer.succeed(DbService, countingDb),
        redisLayer,
        AuthzService.layer.pipe(Layer.provide(redisLayer)),
      )

      return yield* Effect.gen(function* () {
        const authz = yield* AuthzService
        const redis = yield* RedisService
        const key = buildPrincipalCacheKey(0, MEMBER_USER_ID)
        const old = JSON.stringify({
          id: MEMBER_USER_ID,
          name: '旧缓存脏名',
          email: null,
          isDisabled: false,
          isSuperAdmin: false,
          departmentId: null,
          dataScope: 'ALL',
          visibleDepartmentIds: [],
          subtreeDepartmentIds: [],
          roles: [{ id: SEED_IDS.roleMember, code: 'member', permissions: ['user:write'] }],
        })
        yield* redis.set(key, old, 300)
        assert.equal((yield* redis.getPrincipalCache(MEMBER_USER_ID)).raw, old)
        const first = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.equal((yield* redis.getPrincipalCache(MEMBER_USER_ID)).raw, JSON.stringify(first))
        const second = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.strictEqual(first?.email, 'member@verluma.dev')
        assert.strictEqual(second?.email, 'member@verluma.dev')
        assert.strictEqual(dbUseCalls, 1)

        yield* authz.invalidateUserCache(MEMBER_USER_ID)
        const third = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.strictEqual(third?.email, 'member@verluma.dev')
        assert.strictEqual(dbUseCalls, 2)
      }).pipe(Effect.provide(testLayer))
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('超管仍能解释自定义覆盖，单次装载后可直接复用缓存', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const roleId = randomUUID()
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(roles).values({
            id: roleId,
            name: '自定义授权',
            code: roleId,
            permissions: ['user:read'],
            scopeOverrides: [
              {
                permission: 'user:read',
                dataScope: 'CUSTOM',
                customDepartmentIds: [SEED_IDS.deptRd],
              },
            ],
          }),
        ),
        () => db.use((d) => d.delete(roles).where(eq(roles.id, roleId))).pipe(Effect.orDie),
      )
      yield* db.use((d) => d.insert(userRoles).values({ userId: SEED_IDS.userSuperAdmin, roleId }))
      let calls = 0
      const countingDb = DbService.of({
        ...db,
        use: (fn) => {
          calls++
          return db.use(fn)
        },
      })
      const load = loadPrincipalFromDb(SEED_IDS.userSuperAdmin).pipe(
        Effect.provideService(DbService, countingDb),
      )
      const admin = yield* load
      assert.isNotNull(admin)
      assert.isTrue(
        explainScopeGrants(admin, 'user:read', { departmentId: SEED_IDS.deptRd }).some(
          (source) => source.roleCode === roleId && source.overridden && source.matched,
        ),
      )
      assert.deepEqual(yield* load, admin)
      assert.equal(calls, 1)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.dbLayer, redisLayerStub()))),
  )

  it.effect('顺序两次加载各自回源一次', () =>
    Effect.gen(function* () {
      const realDb = yield* DbService
      let dbUseCalls = 0
      const countingDb = DbService.of({
        ...realDb,
        use: (fn) =>
          Effect.gen(function* () {
            dbUseCalls += 1
            return yield* realDb.use(fn)
          }),
      })

      return yield* Effect.gen(function* () {
        const first = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        const second = yield* loadPrincipalFromDb(MEMBER_USER_ID)
        assert.strictEqual(first?.email, 'member@verluma.dev')
        assert.strictEqual(second?.email, 'member@verluma.dev')
        assert.strictEqual(dbUseCalls, 2)
      }).pipe(Effect.provide(Layer.succeed(DbService, countingDb)))
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('无 RedisService 时仍可加载完整 PG 权限主体', () =>
    Effect.gen(function* () {
      const principal = yield* loadPrincipalFromDb(MEMBER_USER_ID)
      assert.strictEqual(principal?.email, 'member@verluma.dev')
      assert.strictEqual(resolveActionAuthority(principal!, 'dict:read').dataScope, 'SELF_ONLY')
      assert.include(principal?.roles.map((r) => r.code) ?? [], 'member')
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('角色同时含有效与未知权限时拒绝加载整个主体', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: sql`ARRAY['dict:read', 'retired:permission']` })
              .where(eq(roles.id, SEED_IDS.roleMember)),
          )
          const error = yield* Effect.flip(loadPrincipalFromDb(MEMBER_USER_ID))
          assert.include(error, { code: 'INTERNAL_SERVER_ERROR', status: 500 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('读取用户名，仅当归属部门未软删除时读取部门名', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const assigned = yield* loadPrincipalFromDb(MEMBER_USER_ID)
          assert.strictEqual(assigned?.username, 'member')
          assert.strictEqual(assigned?.departmentName, '研发中心')

          yield* setUserDepartment(MEMBER_USER_ID, null)
          const unassigned = yield* loadPrincipalFromDb(MEMBER_USER_ID)
          assert.strictEqual(unassigned?.username, 'member')
          assert.isNull(unassigned?.departmentName)

          yield* setUserDepartment(MEMBER_USER_ID, SEED_IDS.deptRd)
          const deletedAt = yield* currentInstant
          yield* db.use((d) =>
            d.update(departments).set({ deletedAt }).where(eq(departments.id, SEED_IDS.deptRd)),
          )
          const deletedDepartment = yield* loadPrincipalFromDb(MEMBER_USER_ID)
          assert.strictEqual(deletedDepartment?.username, 'member')
          assert.strictEqual(deletedDepartment?.departmentId, SEED_IDS.deptRd)
          assert.isNull(deletedDepartment?.departmentName)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('authorizeAction 保留为可拓展能力，非 oRPC 场景可显式调用校验动作权限', () => {
    const makeCtx = (
      permissions: readonly ('dict:read' | 'user:write')[],
      isDisabled = false,
    ): RequestContext => ({
      traceId: 'trace-ext-authz',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: 'sess-ext',
      user: {
        id: MEMBER_USER_ID,
        email: 'member@verluma.dev',
        name: '研发成员',
        departmentId: null,
        isSuperAdmin: false,
        isDisabled,
        roles: [
          {
            dataScope: 'SELF_ONLY',
            customDepartmentIds: [],
            scopeOverrides: [],
            id: '0195b4e2-0000-7000-8000-000000000102',
            code: 'member',
            permissions,
          },
        ],
      },
    })

    return Effect.gen(function* () {
      const allowedUser = yield* authorizeAction('dict:read').pipe(
        Effect.provideService(CurrentRequestContext, makeCtx(['dict:read'])),
      )
      assert.strictEqual(allowedUser.id, MEMBER_USER_ID)

      const deniedExit = yield* Effect.exit(
        authorizeAction('user:write').pipe(
          Effect.provideService(CurrentRequestContext, makeCtx(['dict:read'])),
        ),
      )
      assert.strictEqual(extractErrorCode(deniedExit), 'FORBIDDEN')

      const disabledExit = yield* Effect.exit(
        authorizeAction('dict:read').pipe(
          Effect.provideService(CurrentRequestContext, makeCtx(['dict:read'], true)),
        ),
      )
      assert.strictEqual(extractErrorCode(disabledExit), 'ACCOUNT_DISABLED')
    }).pipe(Effect.provide(AuthzService.layer))
  })

  it.effect('外部授权不写入主体缓存，缺少有效期或过期时只保留本地授权', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const redis = yield* RedisService
      const roleId = randomUUID()
      const userId = randomUUID()
      const departmentId = SEED_IDS.deptRd
      yield* Effect.acquireRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* insertTestUsers({
              id: userId,
              username: userId.replaceAll('-', ''),
              name: '托管测试账号',
              departmentId,
              enterpriseManaged: true,
            })
            yield* db.use((d) =>
              d.insert(roles).values({
                id: roleId,
                code: roleId,
                name: '授权有效期测试',
                dataScope: 'DEPT_ONLY',
                permissions: ['user:read'],
              }),
            )
            const grant = { userId, roleId, departmentId, source: 'dingtalk' }
            yield* db.use((d) =>
              d.insert(userRoles).values([
                { userId, roleId, departmentId },
                { ...grant, sourceId: 'live', expiresAt: sql`now()+interval '1 hour'` },
                { ...grant, sourceId: 'expired', expiresAt: sql`now()-interval '1 second'` },
                { ...grant, sourceId: 'missing' },
              ]),
            )
          }),
        ),
        () =>
          db
            .withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) => d.delete(users).where(eq(users.id, userId)))
                yield* db.use((d) => d.delete(roles).where(eq(roles.id, roleId)))
              }),
            )
            .pipe(Effect.orDie),
      )
      const principal = yield* loadPrincipalFromDb(userId)
      assert.isNotNull(principal)
      assert.isTrue(principal.enterpriseManaged)
      assert.sameMembers(
        principal.roles.map(({ sourceId }) => sourceId),
        ['manual', 'live'],
      )
      const cached = yield* redis.getPrincipalCache(userId)
      assert.isNull(cached.raw)
      // 即使旧进程写入了包含企业授权的缓存，也必须回源重查。
      yield* redis.set(cached.key, JSON.stringify(principal), 60)
      yield* db.use((d) =>
        d
          .update(userRoles)
          .set({ expiresAt: sql`now()` })
          .where(eq(userRoles.sourceId, 'live')),
      )
      const after = yield* loadPrincipalFromDb(userId)
      assert.isNotNull(after)
      assert.deepEqual(
        after.roles.map(({ sourceId }) => sourceId),
        ['manual'],
      )
      const { enterpriseManaged: _managed, ...legacy } = after
      yield* redis.set(cached.key, JSON.stringify({ ...legacy, name: '旧缓存' }), 60)
      assert.isTrue((yield* loadPrincipalFromDb(userId))?.enterpriseManaged)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.dbLayer, redisLayerStub()))),
  )

  it.effect('同一角色跨部门、多来源独立生效，撤销来源及退出兼职时逐条失效', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const userId = MEMBER_USER_ID
          const roleId = randomUUID()
          const { deptRd, deptOps } = SEED_IDS
          yield* setUserDepartments(userId, deptRd, [deptRd, deptOps])
          yield* db.use((d) =>
            d.insert(roles).values({
              id: roleId,
              code: 'multidept',
              name: '兼职查看',
              dataScope: 'DEPT_ONLY',
              permissions: ['user:read', 'user:write'],
              scopeOverrides: [
                { permission: 'user:write', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
              ],
            }),
          )
          const external = randomUUID()
          yield* db.use((d) =>
            d.insert(userRoles).values([
              { userId, roleId, departmentId: deptRd },
              { userId, roleId, departmentId: deptOps },
              {
                userId,
                roleId,
                departmentId: deptOps,
                source: 'dingtalk',
                sourceId: external,
                expiresAt: sql`now()+interval '1 hour'`,
              },
              { userId, roleId },
            ]),
          )
          const loaded = yield* loadPrincipalFromDb(userId)
          assert.isNotNull(loaded)
          assert.sameMembers([...(loaded.departmentIds ?? [])], [deptOps, deptRd])
          assert.equal(loaded.departmentId, deptRd)
          assert.sameMembers(
            [...resolveActionAuthority(loaded, 'user:read').visible],
            [deptRd, deptOps],
          )
          assert.deepEqual(resolveDataScope(loaded, 'user:write'), {
            kind: 'SELF',
            ownerId: userId,
          })
          const matched = explainScopeGrants(loaded, 'user:read', { departmentId: deptOps }).filter(
            (row) => row.matched,
          )
          assert.sameMembers(
            matched.map((row) => row.sourceId),
            ['manual', external],
          )
          yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.sourceId, external)))
          const manual = yield* loadPrincipalFromDb(userId)
          assert.isNotNull(manual)
          assert.sameMembers(
            [...resolveActionAuthority(manual, 'user:read').visible],
            [deptRd, deptOps],
          )
          // 模拟历史绑定仍在，加载和强制复验不可仅凭角色行恢复权限。
          yield* setUserDepartment(userId, deptRd)
          const after = yield* loadPrincipalFromDb(userId)
          assert.isNotNull(after)
          assert.deepEqual(resolveDataScope(after, 'user:read'), {
            kind: 'DEPT',
            ownerId: userId,
            departmentId: deptRd,
          })
          assert.lengthOf(
            after.roles.filter((role) => role.id === roleId),
            1,
          )
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect(
    'DEPT_AND_CHILDREN + CUSTOM 合并时严格区分 visibleDepartmentIds 与 subtreeDepartmentIds',
    () => {
      const redisLayer = redisLayerStub()
      const testLayer = Layer.mergeAll(harness.dbLayer, redisLayer)

      const ROOT_DEPT_ID = '0195b4e2-0000-7000-8000-000000000001'
      const DEPT_A_ID = '0195b4e2-0000-7000-8000-000000000701'
      const DEPT_A1_ID = '0195b4e2-0000-7000-8000-000000000702'
      const DEPT_X_ID = '0195b4e2-0000-7000-8000-000000000703'
      const DEPT_X1_ID = '0195b4e2-0000-7000-8000-000000000704'
      const ROLE_TREE_ID = '0195b4e2-0000-7000-8000-000000000711'
      const ROLE_CUSTOM_ID = '0195b4e2-0000-7000-8000-000000000712'
      const MIXED_USER_ID = '0195b4e2-0000-7000-8000-000000000721'
      const UNASSIGNED_MIXED_USER_ID = '0195b4e2-0000-7000-8000-000000000722'

      return harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            yield* db.use((d) =>
              d.insert(departments).values([
                {
                  id: DEPT_A_ID,
                  parentId: ROOT_DEPT_ID,
                  code: 'PL_DEPT_A',
                  name: '测试事业部A',
                  ancestors: `/${ROOT_DEPT_ID}`,
                  sortOrder: 1,
                  status: 'active',
                },
                {
                  id: DEPT_A1_ID,
                  parentId: DEPT_A_ID,
                  code: 'PL_DEPT_A1',
                  name: '测试事业部A子组',
                  ancestors: `/${ROOT_DEPT_ID}/${DEPT_A_ID}`,
                  sortOrder: 2,
                  status: 'active',
                },
                {
                  id: DEPT_X_ID,
                  parentId: ROOT_DEPT_ID,
                  code: 'PL_DEPT_X',
                  name: '测试平级事业部X',
                  ancestors: `/${ROOT_DEPT_ID}`,
                  sortOrder: 3,
                  status: 'active',
                },
                {
                  id: DEPT_X1_ID,
                  parentId: DEPT_X_ID,
                  code: 'PL_DEPT_X1',
                  name: '测试平级事业部X子组',
                  ancestors: `/${ROOT_DEPT_ID}/${DEPT_X_ID}`,
                  sortOrder: 4,
                  status: 'active',
                },
              ]),
            )

            yield* db.use((d) =>
              d.insert(roles).values([
                {
                  id: ROLE_TREE_ID,
                  code: 'pl_dept_tree_role',
                  name: '子树主管角色',
                  dataScope: 'DEPT_AND_CHILDREN',
                  permissions: ['user:read', 'user:write'],
                  isSystem: false,
                  status: 'active',
                },
                {
                  id: ROLE_CUSTOM_ID,
                  code: 'pl_custom_dx_role',
                  name: '跨部门X自定义角色',
                  dataScope: 'CUSTOM',
                  permissions: ['user:read'],
                  isSystem: false,
                  status: 'active',
                },
              ]),
            )

            yield* db.use((d) =>
              d.insert(roleDepartments).values({
                roleId: ROLE_CUSTOM_ID,
                departmentId: DEPT_X_ID,
              }),
            )

            yield* insertTestUsers([
              {
                id: MIXED_USER_ID,
                name: '复合范围主管',
                email: 'mixed-scope@verluma.dev',
                username: 'mixed-scope',
                departmentId: DEPT_A_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: UNASSIGNED_MIXED_USER_ID,
                name: '无部门复合范围用户',
                email: 'unassigned-mixed@verluma.dev',
                username: 'unassigned-mixed',
                departmentId: null,
                status: 'active',
                isSuperAdmin: false,
              },
            ])

            yield* db.use((d) =>
              d.insert(userRoles).values([
                { userId: MIXED_USER_ID, roleId: ROLE_TREE_ID, departmentId: DEPT_A_ID },
                { userId: MIXED_USER_ID, roleId: ROLE_CUSTOM_ID },
                { userId: UNASSIGNED_MIXED_USER_ID, roleId: ROLE_TREE_ID },
                { userId: UNASSIGNED_MIXED_USER_ID, roleId: ROLE_CUSTOM_ID },
              ]),
            )

            const mixed = yield* loadPrincipalFromDb(MIXED_USER_ID)
            assert.isNotNull(mixed)
            assert.strictEqual(mixed.name, '复合范围主管')
            assert.strictEqual(
              resolveActionAuthority(mixed, 'user:read').dataScope,
              'DEPT_AND_CHILDREN',
            )
            assert.deepStrictEqual(
              [...resolveActionAuthority(mixed, 'user:read').visibleDepartmentIds].sort(),
              [DEPT_A_ID, DEPT_A1_ID, DEPT_X_ID].sort(),
            )
            // subtreeDepartmentIds 绝不得混入 CUSTOM 扁平部门 DEPT_X_ID，也不包含 DEPT_X1_ID
            assert.deepStrictEqual(
              [...resolveActionAuthority(mixed, 'user:read').subtreeDepartmentIds].sort(),
              [DEPT_A_ID, DEPT_A1_ID].sort(),
            )

            // 无归属部门但持有 DEPT_AND_CHILDREN + CUSTOM 时：subtreeDepartmentIds 为空且 dataScope 降级为 CUSTOM
            const unassigned = yield* loadPrincipalFromDb(UNASSIGNED_MIXED_USER_ID)
            assert.isNotNull(unassigned)
            assert.strictEqual(resolveActionAuthority(unassigned, 'user:read').dataScope, 'CUSTOM')
            assert.deepStrictEqual(
              resolveActionAuthority(unassigned, 'user:read').visibleDepartmentIds,
              [DEPT_X_ID],
            )
            assert.deepStrictEqual(
              resolveActionAuthority(unassigned, 'user:read').subtreeDepartmentIds,
              [],
            )
          }),
        )
        .pipe(Effect.provide(testLayer))
    },
  )

  it.effect(
    '适用部门为空或已软删除时，DEPT_ONLY 与 DEPT_AND_CHILDREN 都不生效，不能维护独立的同范围角色',
    () => {
      const DELETED_DEPT_ID = '0195b4e2-0000-7000-8000-000000000731'
      const ROLE_DEPT_ONLY_ID = '0195b4e2-0000-7000-8000-000000000732'
      const ROLE_TREE_ID = '0195b4e2-0000-7000-8000-000000000733'
      const USER_NULL_DEPT_ONLY_ID = '0195b4e2-0000-7000-8000-000000000734'
      const USER_NULL_TREE_ID = '0195b4e2-0000-7000-8000-000000000735'
      const USER_DELETED_DEPT_ONLY_ID = '0195b4e2-0000-7000-8000-000000000736'
      const USER_DELETED_TREE_ID = '0195b4e2-0000-7000-8000-000000000737'

      return harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const deletedAt = yield* currentInstant

            yield* db.use((d) =>
              d.insert(departments).values({
                id: DELETED_DEPT_ID,
                parentId: SEED_IDS.deptHq,
                code: 'PL_SOFT_DELETED_DEPT',
                name: '已软删部门',
                ancestors: `/${SEED_IDS.deptHq}`,
                sortOrder: 90,
                status: 'active',
                deletedAt,
              }),
            )

            yield* db.use((d) =>
              d.insert(roles).values([
                {
                  id: ROLE_DEPT_ONLY_ID,
                  code: 'pl_degrade_dept_only',
                  name: '本部门角色',
                  dataScope: 'DEPT_ONLY',
                  permissions: ['user:write'],
                  isSystem: false,
                  status: 'active',
                },
                {
                  id: ROLE_TREE_ID,
                  code: 'pl_degrade_tree',
                  name: '部门子树角色',
                  dataScope: 'DEPT_AND_CHILDREN',
                  permissions: ['user:write'],
                  isSystem: false,
                  status: 'active',
                },
              ]),
            )

            yield* insertTestUsers([
              {
                id: USER_NULL_DEPT_ONLY_ID,
                name: '无部门本部门角色用户',
                email: 'null-dept-only@verluma.dev',
                username: 'null-dept-only',
                departmentId: null,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: USER_NULL_TREE_ID,
                name: '无部门子树角色用户',
                email: 'null-tree@verluma.dev',
                username: 'null-tree',
                departmentId: null,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: USER_DELETED_DEPT_ONLY_ID,
                name: '软删部门本部门角色用户',
                email: 'deleted-dept-only@verluma.dev',
                username: 'deleted-dept-only',
                departmentId: DELETED_DEPT_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: USER_DELETED_TREE_ID,
                name: '软删部门子树角色用户',
                email: 'deleted-tree@verluma.dev',
                username: 'deleted-tree',
                departmentId: DELETED_DEPT_ID,
                status: 'active',
                isSuperAdmin: false,
              },
            ])

            yield* db.use((d) =>
              d.insert(userRoles).values([
                { userId: USER_NULL_DEPT_ONLY_ID, roleId: ROLE_DEPT_ONLY_ID },
                { userId: USER_NULL_TREE_ID, roleId: ROLE_TREE_ID },
                {
                  userId: USER_DELETED_DEPT_ONLY_ID,
                  roleId: ROLE_DEPT_ONLY_ID,
                  departmentId: DELETED_DEPT_ID,
                },
                {
                  userId: USER_DELETED_TREE_ID,
                  roleId: ROLE_TREE_ID,
                  departmentId: DELETED_DEPT_ID,
                },
              ]),
            )

            for (const userId of [
              USER_NULL_DEPT_ONLY_ID,
              USER_NULL_TREE_ID,
              USER_DELETED_DEPT_ONLY_ID,
              USER_DELETED_TREE_ID,
            ]) {
              const loaded = yield* loadPrincipalFromDb(userId)
              assert.isNotNull(loaded)
              assert.strictEqual(resolveActionAuthority(loaded, 'user:write').dataScope, 'NONE')
              assert.deepStrictEqual(
                resolveActionAuthority(loaded, 'user:write').visibleDepartmentIds,
                [],
              )
              assert.deepStrictEqual(loaded.roles, [])
              assert.deepStrictEqual(resolveDataScope(loaded, 'user:write'), {
                kind: 'NONE',
              })
              assert.isFalse(
                evaluateGrantAuthority(
                  prepareGrantActor(loaded),
                  {
                    dataScope: 'DEPT_ONLY',
                    permissions: ['user:write'],
                    scopeOverrides: [],
                  },
                  'user:write',
                ).allowed,
              )
              assert.isFalse(
                evaluateGrantAuthority(
                  prepareGrantActor(loaded),
                  {
                    dataScope: 'DEPT_AND_CHILDREN',
                    permissions: ['user:write'],
                    scopeOverrides: [],
                  },
                  'user:write',
                ).allowed,
              )
            }
          }),
        )
        .pipe(Effect.provide(harness.dbLayer))
    },
  )
})

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 主体快照', () => {
  it.effect('跨连接提交角色撤权与部门移动时，正在读取的主体只看到同一版数据', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const userId = randomUUID()
      const roleId = randomUUID()
      const departmentId = randomUUID()
      const childId = randomUUID()

      yield* Effect.acquireUseRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(departments).values([
                { id: departmentId, code: departmentId, name: '部门', ancestors: '/' },
                {
                  id: childId,
                  code: childId,
                  name: '子部门',
                  parentId: departmentId,
                  ancestors: `/${departmentId}`,
                },
              ]),
            )
            yield* insertTestUsers({
              id: userId,
              email: `${userId}@example.test`,
              username: userId.replaceAll('-', ''),
              name: '快照测试',
              departmentId,
            })
            yield* db.use((d) =>
              d.insert(roles).values({
                id: roleId,
                code: roleId,
                name: '快照测试角色',
                dataScope: 'DEPT_AND_CHILDREN',
                permissions: ['user:read'],
              }),
            )
            yield* db.use((d) => d.insert(userRoles).values({ userId, roleId, departmentId }))
          }),
        ),
        () =>
          Effect.gen(function* () {
            const firstRead = yield* Deferred.make<void>()
            const resume = yield* Deferred.make<void>()
            let isFirst = true
            const gatedDb = DbService.of({
              ...db,
              use: (query) =>
                Effect.gen(function* () {
                  const first = isFirst
                  isFirst = false
                  const rows = yield* db.use(query)
                  if (first) {
                    yield* Deferred.succeed(firstRead, undefined)
                    yield* Deferred.await(resume)
                  }
                  return rows
                }),
            })
            const loading = yield* Effect.forkChild(
              loadPrincipalFromDb(userId).pipe(
                Effect.provideService(DbService, gatedDb),
                Effect.onExit(() => Deferred.succeed(firstRead, undefined)),
              ),
            )
            yield* Deferred.await(firstRead)
            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, userId)))
                yield* db.use((d) =>
                  d
                    .update(departments)
                    .set({ ancestors: '/', parentId: null })
                    .where(eq(departments.id, childId)),
                )
              }),
            )
            yield* Deferred.succeed(resume, undefined)

            const initial = yield* Fiber.join(loading)
            assert.deepEqual(
              initial?.roles.map((role) => role.permissions),
              [['user:read']],
            )
            assert.sameMembers(
              [...(initial?.roles[0]?.subtreeDepartmentIds ?? [])],
              [departmentId, childId],
            )
            const fresh = yield* loadPrincipalFromDb(userId)
            assert.deepEqual(fresh?.roles, [])
            assert.equal(resolveDataScope(fresh!, 'user:read').kind, 'NONE')
          }),
        () =>
          db
            .withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, userId)))
                yield* db.use((d) => d.delete(users).where(eq(users.id, userId)))
                yield* db.use((d) => d.delete(roles).where(eq(roles.id, roleId)))
                yield* db.use((d) => d.delete(departments).where(eq(departments.id, childId)))
                yield* db.use((d) => d.delete(departments).where(eq(departments.id, departmentId)))
              }),
            )
            .pipe(Effect.orDie),
      )
    }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!))),
  )
})
