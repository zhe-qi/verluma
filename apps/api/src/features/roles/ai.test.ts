import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll, vi } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { createAiCapabilityRegistry } from '#shared/ai/capabilities'
import { currentInstant } from '#shared/current-instant'
import { setUserDepartment } from '#shared/data-scope/strategy'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { agentQuery } from './agent.ts'
import { resolveSemanticRoleForAi } from './ai.ts'

const queryRoleMembers = agentQuery.execute

const permissions = ['role:read', 'user:read'] as const
const actor: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  name: '成员查询员',
  email: null,
  departmentId: hasDepartmentScope ? SEED_IDS.deptRd : null,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: SEED_IDS.roleDeptManager,
      code: 'reader',
      permissions,
      dataScope: 'ALL',
      scopeOverrides: [],
      customDepartmentIds: [],
    },
  ],
}

const input = { roleId: SEED_IDS.roleMember, mode: 'runtime', page: 1, pageSize: 20 } as const
const tool = createAiCapabilityRegistry(createFeatureAiCapabilities()).getReadTool(
  'queryRoleMembers',
)!

it('模型只获取单项覆盖的权限和范围，隐藏权限字段同时隐藏覆盖', () => {
  const query = createAiCapabilityRegistry(createFeatureAiCapabilities()).getReadTool('queryRoles')!
  const scope = { permission: 'user:read', dataScope: 'CUSTOM' }
  const role = {
    id: input.roleId,
    permissions: [scope.permission],
    customDepartmentIds: [SEED_IDS.deptHq],
    scopeOverrides: [{ ...scope, customDepartmentIds: [SEED_IDS.deptOps] }],
  }
  assert.deepEqual(query.projectForModel(role, new Set()).value, {
    id: role.id,
    permissions: role.permissions,
    scopeOverrides: [scope],
  })
  assert.deepEqual(query.projectForModel({ items: [role] }, new Set(['permissions'])).value, {
    items: [{ id: role.id }],
  })
})

it('只暴露固定双权限、单个角色和明确口径，卡片与模型均仅保留必要字段', () => {
  assert.isNotNull(tool.inputSchema(new Set(permissions)))
  assert.deepEqual(tool.fixedReadPermissions, permissions)
  assert.deepEqual(tool.parse(input).requiredReadPermissions, permissions)
  assert.isTrue(tool.currentTurnOnly)
  for (const args of [
    { roleId: input.roleId },
    { ...input, mode: 'other' },
    { ...input, roleId: 'member' },
    { ...input, roleIds: [input.roleId] },
    { ...input, pageSize: 51 },
  ]) {
    assert.throws(() => tool.parse(args))
  }
  const pagination = { page: 1, pageSize: 20, total: 1, totalPages: 1 }
  const row = { id: actor.id, username: 'member', status: 'active' }
  const raw = {
    items: [{ ...row, email: 'hidden@example.test', roleCodes: ['other'] }],
    pagination,
  }
  assert.deepEqual(tool.projectCardResult?.(raw), { items: [row], pagination })
  assert.deepEqual(tool.projectForModel(raw, new Set(['username'])).value, {
    items: [{ id: row.id, status: row.status }],
    pagination,
  })
  const published: string[] = []
  agentQuery.publishIfAllowed((name, _description, schema, _execute, output) => {
    published.push(name)
    assert.isFalse(schema.safeParse({ ...input, roleIds: [input.roleId] }).success)
    assert.deepEqual(output?.parse(raw), {
      items: [{ id: row.id, status: row.status }],
      pagination,
    })
  }, new Set(permissions))
  assert.deepEqual(published, ['queryRoleMembers'])
})

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  await seedDatabase(drizzle({ client: harness.pg }))
  return () => harness.close()
})

function run<A, E>(effect: Effect.Effect<A, E, CurrentActor | DbService | AuthzService>) {
  return harness
    .runInRollbackTx(() => effect)
    .pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
    )
}

it.effect('缺少任一读权时隐藏工具，直接调用和角色语义解析均不读库', () =>
  run(
    Effect.gen(function* () {
      using query = vi.spyOn(harness.pg, 'query')
      for (const granted of [[], ['role:read'], ['user:read']] as const) {
        assert.isNull(tool.inputSchema(new Set(granted)))
        agentQuery.publishIfAllowed(() => assert.fail('缺一端权限仍向外部发布'), new Set(granted))
        const asReader = Effect.provideService(CurrentActor, {
          ...actor,
          roles: [{ ...actor.roles[0]!, id: randomUUID(), code: 'limited', permissions: granted }],
        })
        for (const mode of ['runtime', 'management'] as const) {
          const error = yield* queryRoleMembers({ ...input, mode }).pipe(asReader, Effect.flip)
          assert.equal(error.code, 'FORBIDDEN')
        }
        assert.deepEqual(yield* resolveSemanticRoleForAi({ roleCode: 'member' }).pipe(asReader), {
          kind: 'not_found',
        })
      }
      assert.isEmpty(query.mock.calls)
    }),
  ),
)

it.effect('运行态排除停用账号及停用角色，管理态保留绑定，两者均排除软删记录', () =>
  run(
    Effect.gen(function* () {
      const db = yield* DbService
      const roleId = randomUUID()
      const deletedAt = yield* currentInstant
      yield* db.use((d) => d.insert(roles).values({ id: roleId, code: roleId, name: '绑定测试' }))
      const members = yield* db.use((d) =>
        d
          .insert(users)
          .values([
            { name: 'A', username: 'enabled' },
            { name: 'B', username: 'disabled', status: 'disabled' },
            { name: 'C', username: 'deleted', deletedAt: sql`now()` },
          ])
          .returning({ id: users.id }),
      )
      yield* db.use((d) =>
        d.insert(userRoles).values(members.map(({ id }) => ({ roleId, userId: id }))),
      )
      const active = queryRoleMembers({ ...input, roleId })
      const all = queryRoleMembers({ ...input, roleId, mode: 'management' })
      assert.deepEqual(
        (yield* active).items.map(({ username }) => username),
        ['enabled'],
      )
      const expected = yield* all
      assert.deepEqual(
        expected.items.map(({ username }) => username),
        ['enabled', 'disabled'],
      )
      assert.equal(expected.pagination.total, 2)
      yield* db.use((d) => d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, roleId)))
      assert.equal((yield* active).pagination.total, 0)
      assert.deepEqual(yield* all, expected)
      yield* db.use((d) => d.update(roles).set({ deletedAt }).where(eq(roles.id, roleId)))
      assert.equal((yield* active).pagination.total, 0)
      assert.equal((yield* Effect.flip(all)).code, 'NOT_FOUND')
    }),
  ),
)

it.effect('同一人绑定多个角色仍只计一次，本人、无归属及部门范围均在分页前裁剪', () =>
  run(
    Effect.gen(function* () {
      const db = yield* DbService
      const [peer, outsider] = yield* db.use((d) =>
        d
          .insert(users)
          .values([
            { name: 'A', username: 'peer' },
            { name: 'B', username: 'outsider' },
          ])
          .returning({ id: users.id }),
      )
      if (hasDepartmentScope) {
        yield* setUserDepartment(peer!.id, SEED_IDS.deptRd)
        yield* setUserDepartment(outsider!.id, SEED_IDS.deptOps)
      }
      yield* db.use((d) =>
        d.insert(userRoles).values([
          { roleId: input.roleId, userId: peer!.id },
          { roleId: input.roleId, userId: outsider!.id },
          { roleId: SEED_IDS.roleDeptManager, userId: peer!.id, departmentId: SEED_IDS.deptRd },
        ]),
      )
      for (const mode of ['runtime', 'management'] as const) {
        const members = queryRoleMembers({ ...input, mode })
        assert.equal((yield* members).pagination.total, 3)
        for (const permission of permissions) {
          const limited = yield* members.pipe(
            Effect.provideService(CurrentActor, {
              ...actor,
              roles: [
                {
                  ...actor.roles[0]!,
                  scopeOverrides: [{ permission, dataScope: 'SELF_ONLY', customDepartmentIds: [] }],
                },
              ],
            }),
          )
          assert.deepEqual(
            limited.items.map((row) => row.id),
            [actor.id],
          )
          assert.equal(limited.pagination.total, 1)
        }
        {
          const asSelf = Effect.provideService(CurrentActor, {
            ...actor,
            roles: [{ ...actor.roles[0]!, dataScope: 'SELF_ONLY' }],
            departmentId: null,
          })
          const self = yield* members.pipe(asSelf)
          assert.deepEqual(
            self.items.map(({ id }) => id),
            [actor.id],
          )
          assert.equal(self.pagination.total, 1)
          const hidden = yield* queryRoleMembers({
            ...input,
            mode,
            roleId: SEED_IDS.roleDeptManager,
          }).pipe(asSelf)
          assert.isEmpty(hidden.items)
          assert.equal(hidden.pagination.total, 0)
        }
        if (!hasDepartmentScope) {
          continue
        }
        const ids = []
        for (const page of [1, 2, 3]) {
          const result = yield* queryRoleMembers({ ...input, mode, page, pageSize: 1 }).pipe(
            Effect.provideService(CurrentActor, {
              ...actor,
              departmentIds: [SEED_IDS.deptRd],
              roles: [
                {
                  ...actor.roles[0]!,
                  permissions: ['user:read'],
                  departmentId: SEED_IDS.deptRd,
                  dataScope: 'DEPT_ONLY',
                },
                { ...actor.roles[0]!, id: SEED_IDS.roleMember, permissions: ['role:read'] },
              ],
            }),
          )
          assert.deepEqual(result.pagination, { page, pageSize: 1, total: 2, totalPages: 2 })
          ids.push(...result.items.map(({ id }) => id))
        }
        assert.sameMembers(ids, [actor.id, peer!.id])
      }
    }),
  ),
)

it.effect('两千名多角色用户分页只需两次查询，核对实际行数、循环和缓冲块', () =>
  run(
    Effect.gen(function* () {
      const db = yield* DbService
      const roleId = randomUUID()
      yield* db.use((d) => d.insert(roles).values({ id: roleId, code: roleId, name: '大角色' }))
      yield* db.executeRows(sql`
      with members as (
        insert into "user"(name,username,status)
        select '测试账号','binding_' || n,'active' from generate_series(1,2000) n
        returning id
      )
      insert into user_roles(user_id,role_id)
      select members.id, binding.id from members
      cross join (values (${roleId}::uuid), (${SEED_IDS.roleMember}::uuid)) as binding(id)
    `)
      using query = vi.spyOn(harness.pg, 'query')
      for (const mode of ['runtime', 'management'] as const) {
        const args = { ...input, roleId, mode }
        query.mockClear()
        const first = yield* queryRoleMembers({ ...args, pageSize: 1 })
        assert.lengthOf(query.mock.calls, 2)
        assert.lengthOf(first.items, 1)
        assert.equal(first.pagination.total, 2000)
        query.mockClear()
        const full = yield* queryRoleMembers(args)
        assert.lengthOf(query.mock.calls, 2)
        assert.lengthOf(full.items, 20)
        assert.deepEqual(full.items[0], first.items[0])
        assert.equal(full.pagination.total, 2000)
        const [statement, params] = query.mock.calls[mode === 'runtime' ? 0 : 1]!
        assert.match(statement, /^select /i)
        const result = yield* Effect.promise(() =>
          harness.pg.query<{ 'QUERY PLAN': string }>(
            'explain (analyze, buffers, timing off) ' + statement,
            params,
          ),
        )
        const plan = result.rows.map((row) => row['QUERY PLAN']).join('\n')
        assert.match(plan, /^Limit .*actual rows=20(?:\.0+)? loops=1/)
        assert.match(plan, /WindowAgg .*actual rows=2000(?:\.0+)? loops=1/)
        assert.include(plan, 'Buffers:')
      }
    }),
  ),
)
