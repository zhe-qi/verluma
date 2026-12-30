import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll, vi } from 'vitest'

import { assignUserRoles } from '#features/users/service'
import { type AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { resolveDataScope } from '#shared/data-scope/plan'
import { loadRoleDepartmentIds } from '#shared/data-scope/strategy'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import {
  AdminUserSchema,
  type CreateRoleInput,
  type RoleScopeOverride,
  type UpdateRoleInput,
} from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { hasNewRoleMembersRepo, lockRoleMembersRepo, updateRoleRepo } from './repo.ts'
import {
  assignRoleMembers,
  createRole,
  getRoleById,
  listRoleMembers,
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
  roles: [],
}
const builtinIds = [SEED_IDS.roleSuperAdmin, SEED_IDS.roleDeptManager, SEED_IDS.roleMember]
const lockedPatches = [
  { permissions: [] },
  { scopeOverrides: [] },
  { dataScope: 'CUSTOM' },
  { customDepartmentIds: [SEED_IDS.deptRd] },
  { status: 'disabled' },
] satisfies Omit<UpdateRoleInput, 'id'>[]

describe('内置角色的授权配置保护（PGlite）', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })
  beforeAll(async () => {
    await seedDatabase(drizzle({ client: harness.pg }))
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

  it.effect('新增和编辑都拒绝没有可用绑定方式的角色，账号与部门的合法角色可保存', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        if (!hasDepartmentScope) {
          return
        }
        const input: CreateRoleInput = {
          code: 'scope_guard',
          name: '部门校验',
          permissions: ['role:read'],
          status: 'active',
          dataScope: 'DEPT_ONLY',
          customDepartmentIds: [],
        }
        assert.equal((yield* Effect.flip(createRole(input))).code, 'UNPROCESSABLE_ENTITY')
        const saved = yield* createRole({ ...input, dataScope: 'SELF_ONLY' })
        assert.equal(
          (yield* Effect.flip(updateRole({ id: saved.id, dataScope: 'DEPT_ONLY' }))).code,
          'UNPROCESSABLE_ENTITY',
        )
        assert.equal((yield* getRoleById(saved.id)).dataScope, 'SELF_ONLY')
        const changed = yield* updateRole({
          id: saved.id,
          dataScope: 'DEPT_ONLY',
          permissions: ['user:read'],
        })
        assert.equal(changed.dataScope, 'DEPT_ONLY')
        assert.equal(
          (yield* Effect.flip(
            updateRole({
              id: saved.id,
              scopeOverrides: [
                { permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] },
              ],
            }),
          )).code,
          'UNPROCESSABLE_ENTITY',
        )
      }),
    ),
  )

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

  it.effect('角色反向管理去重并只移除独立手动授权，已绑定角色不能事后扩大部门授权', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const id = randomUUID()
        const userId = SEED_IDS.userMember
        const departmentId = SEED_IDS.deptRd
        yield* db.use((d) =>
          d.insert(roles).values({
            id,
            code: 'local_reader',
            name: '多来源部门角色',
            permissions: ['user:read'],
          }),
        )
        yield* db.use((d) =>
          d.insert(userRoles).values([
            { userId, roleId: id },
            { userId, roleId: id, departmentId },
            {
              userId,
              roleId: id,
              departmentId,
              source: 'dingtalk',
              sourceId: 'rule-a',
              expiresAt: sql`now()+interval '1 hour'`,
            },
          ]),
        )
        const principal = (yield* loadPrincipalFromDb(userId))!
        const grants = principal.roles.filter((role) => role.id === id)
        if (!hasDepartmentScope) {
          // 裁剪后数据库即使保留了手动和外部部门授权，主体也只能使用独立的账号授权。
          assert.deepEqual(principal.departmentIds, [])
          assert.deepEqual(
            grants.map((grant) => grant.departmentId),
            [null],
          )
          return
        }
        assert.equal(grants.length, 3)
        const list = listRoleMembers({
          id,
          page: 1,
          pageSize: 1,
          sortBy: 'assignedAt',
          sortOrder: 'asc',
        })
        assert.equal((yield* list).pagination.total, 1)
        assert.isTrue((yield* list).items[0]?.hasManualGlobalGrant)
        assert.equal(yield* lockRoleMembersRepo(id, superAdmin.id), `{${userId}}`)
        assert.equal(
          (yield* Effect.flip(updateRole({ id, dataScope: 'DEPT_ONLY' }))).code,
          'UNPROCESSABLE_ENTITY',
        )
        assert.equal((yield* removeRoleMembers({ id, userIds: [userId] })).removedCount, 1)
        assert.equal((yield* list).pagination.total, 1)
        assert.isFalse((yield* list).items[0]?.hasManualGlobalGrant)
        assert.equal(yield* db.use((d) => d.$count(userRoles, eq(userRoles.roleId, id))), 2)
        const previous = yield* updateRole({ id, dataScope: 'DEPT_ONLY' })
        for (const patch of [
          { dataScope: 'ALL' },
          { dataScope: 'CUSTOM', customDepartmentIds: [departmentId] },
          { permissions: ['user:read', 'role:write'] },
          {
            scopeOverrides: [
              { permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] },
            ],
          },
          {
            scopeOverrides: [
              { permission: 'user:read', dataScope: 'CUSTOM', customDepartmentIds: [departmentId] },
            ],
          },
        ] satisfies Omit<UpdateRoleInput, 'id'>[]) {
          const error = yield* Effect.flip(updateRole({ id, ...patch }))
          assert.equal(error.code, 'UNPROCESSABLE_ENTITY')
          assert.deepEqual(yield* getRoleById(id), previous)
        }
        assert.equal(
          (yield* Effect.flip(assignRoleMembers({ id, userIds: [userId] }))).code,
          'FORBIDDEN',
        )
      }),
    ),
  )

  it.effect('两个授权入口均按最终绑定数限制角色，允许满额换绑和重复添加', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const id = SEED_IDS.userMember
        const ids = Array.from({ length: 100 }, () => randomUUID())
        yield* db.use((d) =>
          d
            .insert(roles)
            .values(ids.map((roleId) => ({ id: roleId, code: roleId, name: '授权上限测试' }))),
        )
        const added = ids.slice(0, 99)
        const last = ids[99]!
        yield* db.use((d) =>
          d.insert(userRoles).values(added.map((roleId) => ({ userId: id, roleId }))),
        )
        const grant = { id, addRoleIds: [last], removeRoleIds: [] }
        assert.equal((yield* Effect.flip(assignUserRoles(grant))).code, 'UNPROCESSABLE_ENTITY')
        const members = { id: last, userIds: [id] }
        assert.equal((yield* Effect.flip(assignRoleMembers(members))).code, 'UNPROCESSABLE_ENTITY')
        const updated = AdminUserSchema.parse(
          yield* assignUserRoles({ ...grant, removeRoleIds: [SEED_IDS.roleMember] }),
        )
        assert.sameMembers(updated.roleIds, ids)
        yield* assignRoleMembers(members)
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

  it.effect('锁定快照只计一次实际成员，复核时保留停用成员并排除软删成员', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const id = randomUUID()
        yield* db.use((d) => d.insert(roles).values({ id, code: id, name: '快照角色' }))
        const snapshot = lockRoleMembersRepo(id, superAdmin.id)
        assert.equal(yield* snapshot, '{}')
        yield* db.use((d) => d.insert(userRoles).values({ roleId: id, userId: superAdmin.id }))
        const locked = yield* snapshot
        assert.equal(locked, `{${superAdmin.id}}`)
        const changed = hasNewRoleMembersRepo(id, locked)
        assert.isFalse(yield* changed)
        const member = SEED_IDS.userMember
        yield* db.use((d) => d.insert(userRoles).values({ roleId: id, userId: member }))
        yield* db.use((d) =>
          d.update(users).set({ status: 'disabled' }).where(eq(users.id, member)),
        )
        assert.isTrue(yield* changed)
        yield* db.use((d) =>
          d
            .update(users)
            .set({ deletedAt: sql`now()` })
            .where(eq(users.id, member)),
        )
        assert.isFalse(yield* changed)
        assert.equal(yield* snapshot, locked)
      }),
    ),
  )

  it.effect('提交后仅对实际增删绑定的成员刷新缓存，单项范围变更刷新策略版本', () =>
    harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const authz = yield* AuthzService
          const invalidated: string[] = []
          let policyVersion = 0
          const tracked = AuthzService.of({
            ...authz,
            invalidateUserCache: (id) => Effect.sync(() => invalidated.push(id)),
            invalidatePolicyCache: () => Effect.sync(() => ++policyVersion),
          })
          const input = { id: SEED_IDS.roleMember, userIds: [SEED_IDS.userMember] }
          const remove = removeRoleMembers(input).pipe(Effect.provideService(AuthzService, tracked))
          const assign = assignRoleMembers(input).pipe(Effect.provideService(AuthzService, tracked))
          assert.equal((yield* assign).assignedCount, 0)
          assert.equal((yield* remove).removedCount, 1)
          assert.equal((yield* remove).removedCount, 0)
          assert.equal((yield* assign).assignedCount, 1)
          const role = yield* createRole({
            code: 'tracked_scope',
            name: '策略失效测试',
            permissions: ['user:read'],
            dataScope: 'SELF_ONLY',
            customDepartmentIds: [],
            status: 'active',
          })
          yield* updateRole({
            id: role.id,
            scopeOverrides: [
              { permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] },
            ],
          }).pipe(Effect.provideService(AuthzService, tracked))
          assert.equal(policyVersion, 0)
          assert.isEmpty(invalidated)
          yield* flushAfterCommit
          assert.equal(policyVersion, 1)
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
        if (!hasDepartmentScope) {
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

  it.effect('覆盖只作用于本角色已授予的操作，取消、停用、撤销和移出成员后按当前绑定生效', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const userId = SEED_IDS.userMember
        const override: RoleScopeOverride = {
          permission: 'user:read',
          dataScope: 'ALL',
          customDepartmentIds: [],
        }
        const role = yield* createRole({
          code: 'action_scope',
          name: '单项范围',
          status: 'active',
          dataScope: 'SELF_ONLY',
          customDepartmentIds: [],
          permissions: ['user:read', 'user:write'],
          scopeOverrides: [override],
        })
        const { id, scopeOverrides } = role
        assert.deepEqual(scopeOverrides, [override])
        yield* assignRoleMembers({ id, userIds: [userId] })
        const scopes = Effect.gen(function* () {
          const member = (yield* loadPrincipalFromDb(userId))!
          return [
            resolveDataScope(member, 'user:read').kind,
            resolveDataScope(member, 'user:write').kind,
          ]
        })
        assert.deepEqual(yield* scopes, ['ALL', 'SELF'])
        assert.deepEqual((yield* updateRole({ id, name: '修改说明' })).scopeOverrides, [override])
        yield* updateRole({ id, scopeOverrides: [] })
        assert.deepEqual(yield* scopes, ['SELF', 'SELF'])
        yield* updateRole({ id, scopeOverrides })
        yield* updateRole({ id, status: 'disabled' })
        assert.deepEqual(yield* scopes, ['NONE', 'NONE'])
        yield* updateRole({ id, status: 'active' })
        assert.deepEqual(yield* scopes, ['ALL', 'SELF'])
        const revoked = yield* updateRole({ id, permissions: ['user:write'] })
        assert.deepEqual(revoked.scopeOverrides, [])
        assert.deepEqual(yield* scopes, ['NONE', 'SELF'])
        for (const invalid of [
          scopeOverrides,
          [{ permission: 'user:write', dataScope: 'CUSTOM', customDepartmentIds: [] }],
          [
            { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
            { permission: 'user:write', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
          ],
        ] satisfies RoleScopeOverride[][]) {
          const failure = yield* Effect.flip(updateRole({ id, scopeOverrides: invalid }))
          assert.equal(failure.code, 'UNPROCESSABLE_ENTITY')
        }
        assert.deepEqual(yield* getRoleById(id), revoked)
        const custom = updateRole({
          id,
          scopeOverrides: [
            {
              permission: 'user:write',
              dataScope: 'CUSTOM',
              customDepartmentIds: [SEED_IDS.deptOps],
            },
          ],
        })
        if (hasDepartmentScope) {
          yield* custom
          assert.deepEqual(yield* scopes, ['NONE', 'DEPT_SET'])
        } else {
          assert.equal((yield* Effect.flip(custom)).code, 'UNPROCESSABLE_ENTITY')
          assert.deepEqual(yield* scopes, ['NONE', 'SELF'])
        }
        yield* removeRoleMembers({ id, userIds: [userId] })
        assert.deepEqual(yield* scopes, ['NONE', 'NONE'])
      }),
    ),
  )

  it.effect('更新大角色授权时用户锁先于角色锁，绑定参数数量不随成员数增长', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const role = yield* createRole({
          code: 'large_role',
          name: '批量成员',
          permissions: [],
          status: 'active',
          dataScope: 'SELF_ONLY',
          customDepartmentIds: [],
        })
        yield* db.executeRows(sql`
          with added as (
            insert into "user" (name, username)
            select '成员', 'bulk_' || n from generate_series(1, 1025) n returning id
          )
          insert into user_roles (role_id, user_id) select ${role.id}, id from added
        `)
        const query = vi.spyOn(harness.pg, 'query')
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
        const updated = yield* updateRole({ id: role.id, status: 'disabled' })
        assert.strictEqual(updated.status, 'disabled')
        const locks = query.mock.calls.filter(([text]) => /\bfor\s+update\b/i.test(text))
        assert.match(locks[0]![0], /"user"/i)
        assert.match(locks[1]![0], /"roles"/i)
        assert.isBelow(Math.max(...query.mock.calls.map(([, params]) => params?.length ?? 0)), 32)
      }).pipe(Effect.scoped),
    ),
  )

  it.effect('分批授权时仍校验末批成员的停用角色，越权不写入', () =>
    runAs(
      superAdmin,
      Effect.gen(function* () {
        const db = yield* DbService
        const manager = randomUUID()
        const target = randomUUID()
        const hidden = randomUUID()
        yield* db.use((d) =>
          d.insert(roles).values([
            {
              id: manager,
              code: 'manager',
              name: '管理',
              dataScope: 'ALL',
              permissions: ['role:write'],
            },
            { id: target, code: 'editable', name: '待修改' },
            {
              id: hidden,
              code: 'higher',
              name: '停用的高权限角色',
              status: 'disabled',
              permissions: ['user:write'],
            },
          ]),
        )
        yield* db.use((d) =>
          d.insert(userRoles).values({ userId: SEED_IDS.userMember, roleId: manager }),
        )
        yield* db.executeRows(sql`
          with added as (
            insert into "user" (name, username)
            select '普通成员', 'batch_' || n from generate_series(1, 513) n returning id
          )
          insert into user_roles (role_id, user_id) select ${target}, id from added
        `)
        yield* db.executeRows(sql`
          insert into user_roles (role_id, user_id)
          select ${hidden}, user_id from user_roles where role_id = ${target} order by user_id desc limit 1
        `)
        const actor = yield* loadPrincipalFromDb(SEED_IDS.userMember)
        const update = updateRole({ id: target, status: 'disabled' }).pipe(
          Effect.provideService(CurrentActor, actor!),
        )
        const error = yield* Effect.flip(update)
        assert.strictEqual(error.code, 'FORBIDDEN')
        const rename = yield* Effect.flip(
          updateRole({ id: target, name: '仅改名称' }).pipe(
            Effect.provideService(CurrentActor, actor!),
          ),
        )
        assert.strictEqual(rename.code, 'FORBIDDEN')
        assert.equal((yield* getRoleById(target)).name, '待修改')
        assert.strictEqual((yield* getRoleById(target)).status, 'active')
        yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.roleId, hidden)))
        assert.strictEqual((yield* update).status, 'disabled')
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

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 大角色授权', () => {
  it.effect(
    '成员数跨过 65535 个参数的边界时仍能更新权限和状态',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const actor = { ...superAdmin, id: randomUUID() }
        const id = randomUUID()
        // 所有批量数据只在当前事务内可见，验证后整笔回滚。
        const result = yield* Effect.flip(
          db.withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.insert(users).values({
                  id: actor.id,
                  name: '测试管理员',
                  username: actor.id,
                  isSuperAdmin: true,
                }),
              )
              yield* db.use((d) => d.insert(roles).values({ id, code: id, name: '大角色' }))
              for (const size of [65534, 1]) {
                yield* db.executeRows(sql`
                  with added as (
                    insert into "user" (name, username)
                    select '测试成员', uuidv7()::text from generate_series(1, ${size}::int) returning id
                  )
                  insert into user_roles (role_id, user_id) select ${id}, id from added
                `)
                const status = size === 1 ? 'active' : 'disabled'
                const updated = yield* updateRole({ id, status, permissions: ['dict:read'] })
                assert.strictEqual(updated.status, status)
              }
              assert.strictEqual(
                yield* db.use((d) => d.$count(userRoles, eq(userRoles.roleId, id))),
                65535,
              )
              return yield* Effect.fail('rollback' as const)
            }).pipe(Effect.provideService(CurrentActor, actor)),
          ),
        )
        assert.strictEqual(result, 'rollback')
      }).pipe(
        Effect.provide(
          Layer.mergeAll(DbService.layerPostgres(pgUrl!), AuthzService.layer, auditLayerStub()),
        ),
      ),
    60000,
  )
})
