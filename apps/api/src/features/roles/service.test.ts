import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { type AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { loadRoleDepartmentIds } from '#shared/scope-strategy'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { type UpdateRoleInput } from '@verluma/contract'
import { userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { scopeStrategyInstalled } from '../../composition/scope-mode.gen.ts'
import { updateRoleRepo } from './repo.ts'
import {
  assignRoleMembers,
  createRole,
  getRoleById,
  removeRole,
  removeRoleMembers,
  updateRole,
} from './service.ts'

const superAdmin: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '超级管理员',
  email: 'admin@verluma.dev',
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: SEED_IDS.deptHq,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}
const builtinIds = [SEED_IDS.roleSuperAdmin, SEED_IDS.roleDeptManager, SEED_IDS.roleMember]
const lockedPatches = [
  { permissions: [] },
  { dataScope: 'CUSTOM' },
  { customDepartmentIds: [SEED_IDS.deptRd] },
  { status: 'disabled' },
] satisfies Omit<UpdateRoleInput, 'id'>[]

describe('内置角色的授权配置保护（PGlite）', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(async () => {
    await harness.close()
  })

  function runAs<A, E>(
    actor: AuthenticatedUser,
    program: Effect.Effect<A, E, CurrentActor | DbService | AuthzService | AuditService>,
  ) {
    return harness
      .runInRollbackTx(() => program)
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.mergeAll(harness.dbLayer, AuthzService.layer, auditLayerStub())),
      )
  }

  it.effect('超管可修改每个内置角色的名称和说明', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        for (const id of builtinIds) {
          const before = yield* getRoleById(id)
          const patch = { name: before.name + '新版', description: null }
          const updated = yield* updateRole({ id, ...patch })
          assert.deepStrictEqual(updated, { ...before, ...patch, updatedAt: updated.updatedAt })
          assert.deepStrictEqual(yield* getRoleById(id), updated)
        }
      }),
    ),
  )

  it.effect('逐项更新任何内置角色授权字段均返回 409，直接调用仓储也保留原值', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        for (const id of builtinIds) {
          const before = yield* getRoleById(id)
          for (const patch of lockedPatches) {
            const input = { id, name: '应当回滚', ...patch }
            const error = yield* Effect.flip(updateRole(input))
            assert.include(error, { code: 'IMMUTABLE_RESOURCE', status: 409 })
            assert.deepStrictEqual(yield* updateRoleRepo(input, superAdmin.id), {
              status: 'immutable',
            })
            assert.deepStrictEqual(yield* getRoleById(id), before)
          }
        }
      }),
    ),
  )

  it.effect('角色成员增删也拒绝大小写不同的本人 ID', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const input = { id: SEED_IDS.roleMember, userIds: [superAdmin.id.toUpperCase()] }
        assert.equal((yield* Effect.flip(assignRoleMembers(input))).code, 'FORBIDDEN')
        assert.equal((yield* Effect.flip(removeRoleMembers(input))).code, 'FORBIDDEN')
      }),
    ),
  )

  it.effect('提交后仅对实际增删绑定的成员刷新缓存', () =>
    harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const authz = yield* AuthzService
          const invalidated: string[] = []
          const tracked = AuthzService.of({
            ...authz,
            invalidateUserCache: (id) => Effect.sync(() => invalidated.push(id)),
          })
          const input = { id: SEED_IDS.roleMember, userIds: [SEED_IDS.userMember] }
          const remove = removeRoleMembers(input).pipe(Effect.provideService(AuthzService, tracked))
          const assign = assignRoleMembers(input).pipe(Effect.provideService(AuthzService, tracked))
          assert.equal((yield* assign).assignedCount, 0)
          assert.equal((yield* remove).removedCount, 1)
          assert.equal((yield* remove).removedCount, 0)
          assert.equal((yield* assign).assignedCount, 1)
          assert.isEmpty(invalidated)
          yield* flushAfterCommit
          assert.deepEqual(invalidated, [SEED_IDS.userMember, SEED_IDS.userMember])
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, superAdmin),
        Effect.provide(Layer.mergeAll(harness.dbLayer, AuthzService.layer, auditLayerStub())),
      ),
  )

  it.effect('非超管无法修改内置角色名称', () =>
    runAs(
      { ...superAdmin, id: SEED_IDS.userMember, isSuperAdmin: false },
      Effect.gen(function* () {
        const error = yield* Effect.flip(updateRole({ id: SEED_IDS.roleMember, name: '成员改名' }))
        assert.include(error, { code: 'FORBIDDEN', status: 403 })
      }),
    ),
  )

  it.effect('自定义角色仍可更新权限、部门范围与启停状态', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const role = yield* createRole({
          code: 'local_role',
          name: '测试角色',
          permissions: [],
          dataScope: 'SELF_ONLY',
          customDepartmentIds: [],
          status: 'active',
        })
        const patch = {
          permissions: ['dict:read'],
          dataScope: 'CUSTOM',
          customDepartmentIds: [SEED_IDS.deptRd],
          status: 'disabled',
        } satisfies Omit<UpdateRoleInput, 'id'>
        if (!scopeStrategyInstalled) {
          const rejected = yield* Effect.flip(updateRole({ id: role.id, ...patch }))
          assert.include(rejected, { code: 'UNPROCESSABLE_ENTITY', status: 422 })
          assert.deepStrictEqual(yield* getRoleById(role.id), role)
          yield* updateRole({ id: role.id, status: 'disabled', permissions: ['dict:read'] })
          const stored = yield* getRoleById(role.id)
          assert.deepStrictEqual(stored, {
            ...role,
            status: 'disabled',
            permissions: ['dict:read'],
            updatedAt: stored.updatedAt,
          })
          return
        }
        yield* updateRole({ id: role.id, ...patch })
        const stored = yield* getRoleById(role.id)
        assert.deepStrictEqual(stored, { ...role, ...patch, updatedAt: stored.updatedAt })
        yield* removeRole(role.id)
        assert.isFalse((yield* loadRoleDepartmentIds([role.id])).has(role.id))
        assert.deepStrictEqual(
          yield* updateRoleRepo({ id: SEED_IDS.userMember, status: 'disabled' }, superAdmin.id),
          { status: 'missing' },
        )
      }),
    ),
  )

  it.effect('角色写权限撤销后，旧主体不能修改权限或增删绑定', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const actorRole = yield* createRole({
          code: 'stale_role_writer',
          name: '待撤角色写权限',
          status: 'active',
          customDepartmentIds: [],
          dataScope: 'ALL',
          permissions: ['role:write'],
        })
        const target = yield* createRole({
          code: 'stale_role_target',
          name: '待验证角色',
          status: 'active',
          customDepartmentIds: [],
          dataScope: 'SELF_ONLY',
          permissions: [],
        })
        const existingId = randomUUID()
        const candidateId = randomUUID()
        yield* db.use((d) =>
          d.insert(users).values(
            [existingId, candidateId].map((id) => ({
              id,
              name: '测试角色成员',
              email: `${id}@example.test`,
              username: id.replaceAll('-', ''),
            })),
          ),
        )
        yield* assignRoleMembers({ id: target.id, userIds: [existingId] })
        yield* assignRoleMembers({ id: actorRole.id, userIds: [SEED_IDS.userMember] })
        const actor = yield* loadPrincipalFromDb(SEED_IDS.userMember)
        assert.isNotNull(actor)
        yield* updateRole({ id: actorRole.id, permissions: [] })

        const writes = [
          updateRole({ id: target.id, permissions: ['role:write'] }).pipe(Effect.asVoid),
          assignRoleMembers({ id: target.id, userIds: [candidateId] }).pipe(Effect.asVoid),
          removeRoleMembers({ id: target.id, userIds: [existingId] }).pipe(Effect.asVoid),
        ]
        for (const write of writes) {
          const error = yield* Effect.flip(write.pipe(Effect.provideService(CurrentActor, actor!)))
          assert.include(error, { code: 'FORBIDDEN', status: 403 })
        }
        assert.deepEqual(yield* getRoleById(target.id), target)
        const bindings = yield* db.use((d) =>
          d
            .select({ userId: userRoles.userId })
            .from(userRoles)
            .where(eq(userRoles.roleId, target.id)),
        )
        assert.deepEqual(bindings, [{ userId: existingId }])
      }),
    ),
  )

  it.effect('getRoleById 保持无锁读取，修改内置角色授权字段前不锁定角色成员', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const query = vi.spyOn(harness.pg, 'query')
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))

        const detail = yield* getRoleById(SEED_IDS.roleMember)
        assert.strictEqual(detail.id, SEED_IDS.roleMember)
        const getStatements = query.mock.calls.map(([sql]) => sql)
        assert.isNotEmpty(getStatements)
        assert.deepEqual(
          getStatements.filter((sql) => /\bfor\s+(?:share|update)\b/i.test(sql)),
          [],
        )

        query.mockClear()
        const error = yield* Effect.flip(updateRole({ id: SEED_IDS.roleMember, permissions: [] }))
        assert.include(error, { code: 'IMMUTABLE_RESOURCE', status: 409 })
        const updateStatements = query.mock.calls.map(([sql]) => sql)
        assert.isNotEmpty(updateStatements)
        const locks = query.mock.calls.filter(([sql]) => /\bfor\s+update\b/i.test(sql))
        assert.lengthOf(locks, 1)
        assert.match(locks[0]![0], /from "user"/i)
        assert.deepEqual(locks[0]![1], [superAdmin.id])
      }).pipe(Effect.scoped),
    ),
  )
})
