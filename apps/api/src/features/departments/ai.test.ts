import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { beforeAll, expect, vi } from 'vitest'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import { createAiCapabilityRegistry } from '#shared/ai/capabilities'
import { currentInstant } from '#shared/current-instant'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { insertTestUsers } from '#testing/user-membership'
import { instantToDate } from '@verluma/db/columns'
import { departments } from '@verluma/db/schema'

import { listDepartmentMembers, listDepartmentsWithDisabledMembers } from './ai.service.ts'
import { createAiCapabilities } from './ai.ts'

const own = randomUUID()
const outside = randomUUID()
const actor: AuthenticatedUser = {
  id: randomUUID(),
  email: null,
  name: '测试主体',
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: randomUUID(),
      code: 'reader',
      permissions: ['user:read', 'department:read'],
      dataScope: 'DEPT_ONLY',
      departmentId: own,
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
  departmentId: own,
  departmentIds: [own],
}
const all = {
  ...actor,
  roles: [{ ...actor.roles[0]!, departmentId: null, dataScope: 'ALL' }],
} as const
const page = { page: 1, pageSize: 20 }
let harness: PgliteTestHarness

beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it('两个方向均须同时具备部门和用户读取权限，拒绝未声明的反查条件', () => {
  const registry = createAiCapabilityRegistry([createAiCapabilities()])
  const forward = registry.getReadTool('queryDepartmentMembers')!
  const reverse = registry.getReadTool('queryDepartmentsWithDisabledMembers')!
  for (const tool of [forward, reverse]) {
    expect(tool.inputSchema(new Set(['user:read']))).toBeNull()
    expect(tool.inputSchema(new Set(['department:read']))).toBeNull()
    expect(tool.inputSchema(new Set(['department:read', 'user:read']))).not.toBeNull()
    expect(
      tool.parse(tool === forward ? { departmentId: own } : {}).requiredReadPermissions,
    ).toEqual(['department:read', 'user:read'])
  }
  expect(() => reverse.parse({ status: 'active' })).toThrow(z.ZodError)
  expect(() => forward.parse({ departmentId: own, recursive: true })).toThrow(z.ZodError)
})

it.effect('组织可见不能代替成员范围，停用成员按直属部门去重后分页和计数', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const deleted = randomUUID()
        const empty = randomUUID()
        const now = yield* currentInstant
        yield* db.use((d) =>
          d.insert(departments).values([
            { id: own, name: '本部门', code: 'own', sortOrder: 2 },
            { id: outside, name: '范围外', code: 'outside', sortOrder: 1 },
            { id: deleted, name: '已删除部门', code: 'deleted', deletedAt: now },
            { id: empty, name: '只有已删除成员', code: 'empty' },
          ]),
        )
        const account = (username: string, departmentId: string | null) => ({
          name: '测试账号',
          username,
          departmentId,
          status: 'disabled' as const,
        })
        const unassigned = randomUUID()
        yield* insertTestUsers([
          { ...account('owner', own), id: actor.id, status: 'active' },
          account('first', own),
          account('second', own),
          account('outside', outside),
          account('deleted-department', deleted),
          { ...account('unassigned', null), id: unassigned },
          { ...account('deleted-user', empty), deletedAt: instantToDate(now) },
        ])
        const members = (departmentId: string, subject: AuthenticatedUser) =>
          listDepartmentMembers({ ...page, departmentId }).pipe(
            Effect.provideService(CurrentActor, subject),
          )
        const reverse = (subject: AuthenticatedUser, n = 1) =>
          listDepartmentsWithDisabledMembers({ page: n, pageSize: 1 }).pipe(
            Effect.provideService(CurrentActor, subject),
          )
        const self = { ...actor, roles: [{ ...actor.roles[0]!, dataScope: 'SELF_ONLY' }] } as const
        const none = { ...actor, id: unassigned, departmentId: null, departmentIds: [] }
        const custom = {
          ...actor,
          roles: [
            {
              ...actor.roles[0]!,
              departmentId: null,
              dataScope: 'CUSTOM',
              customDepartmentIds: [outside],
            },
          ],
        } as const
        assert.deepEqual((yield* members(own, self)).items, [
          { id: actor.id, username: 'owner', departmentId: own, status: 'active' },
        ])
        assert.lengthOf((yield* members(own, custom)).items, 1)
        assert.lengthOf((yield* members(own, actor)).items, 3)
        assert.lengthOf((yield* members(outside, actor)).items, 0)
        assert.lengthOf((yield* members(deleted, all)).items, 0)
        assert.lengthOf((yield* members(own, none)).items, 0)
        assert.equal((yield* reverse(self)).pagination.total, 0)
        assert.equal((yield* reverse(none)).pagination.total, 0)
        assert.equal((yield* reverse(custom)).items[0]?.id, outside)
        assert.equal((yield* reverse(actor)).items[0]?.id, own)
        assert.equal((yield* reverse(actor)).pagination.total, 1)
        assert.equal((yield* reverse(all)).items[0]?.id, outside)
        assert.equal((yield* reverse(all, 2)).items[0]?.id, own)
        assert.deepEqual(yield* reverse(all, 3), {
          items: [],
          pagination: { page: 3, pageSize: 1, total: 2, totalPages: 2 },
        })
        const disabled = yield* listDepartmentMembers({
          departmentId: own,
          status: 'disabled',
          page: 2,
          pageSize: 2,
        }).pipe(Effect.provideService(CurrentActor, actor))
        assert.deepEqual(disabled, {
          items: [],
          pagination: { page: 2, pageSize: 2, total: 2, totalPages: 1 },
        })
      }),
    )
    .pipe(Effect.provide(harness.dbLayer)),
)

it.effect('100 个部门、2000 名成员时，两个方向每个非空页均为一条查询', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.executeRows(sql`
          insert into departments(code, name)
          select 'scope_' || n, '测试部门' || n from generate_series(1,100) n
        `)
        yield* db.executeRows(sql`
          with members as (
            insert into "user"(name,username,status)
            select '测试账号','member_' || n,
              (case when n <= 200 then 'disabled' else 'active' end)::record_status
            from generate_series(1,2000) n
            returning id,username
          )
          insert into user_departments(user_id,department_id)
          select m.id,d.id from members m
          join departments d on d.code = 'scope_' || (1 + split_part(m.username,'_',2)::int % 100)
        `)
        // 应用角色没有统计信息维护权限，仅对隔离夹具执行 ANALYZE，业务查询仍使用 app_user。
        yield* db.executeRows(sql`set local role none`)
        yield* db.executeRows(sql`analyze departments, "user", user_departments`)
        yield* db.executeRows(sql`set local role app_user`)
        const query = vi.spyOn(harness.pg, 'query')
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
        const small = yield* listDepartmentsWithDisabledMembers({ ...page, pageSize: 1 })
        assert.lengthOf(query.mock.calls, 1)
        assert.equal(small.pagination.total, 100)
        const departmentId = small.items[0]!.id
        query.mockClear()
        const larger = yield* listDepartmentsWithDisabledMembers(page)
        assert.lengthOf(query.mock.calls, 1)
        assert.lengthOf(larger.items, 20)
        assert.equal(larger.pagination.total, 100)
        const reverse = query.mock.calls[0]!
        assert.match(reverse[0], /exists\s*\(select 1/i)
        query.mockClear()
        const first = yield* listDepartmentMembers({ ...page, departmentId, pageSize: 1 })
        assert.lengthOf(query.mock.calls, 1)
        assert.equal(first.pagination.total, 20)
        query.mockClear()
        const full = yield* listDepartmentMembers({ ...page, departmentId })
        assert.lengthOf(query.mock.calls, 1)
        assert.lengthOf(full.items, 20)
        const forward = query.mock.calls[0]!
        for (const [statement, params] of [forward, reverse]) {
          const result = yield* Effect.promise(() =>
            harness.pg.query<{ 'QUERY PLAN': string }>(
              'explain (analyze, buffers, timing off) ' + statement,
              params,
            ),
          )
          const plan = result.rows.map((row) => row['QUERY PLAN']).join('\n')
          assert.match(plan, /actual rows=20(?:\.0+)? loops=1/)
          assert.include(plan, 'Buffers:')
        }
      }).pipe(Effect.scoped),
    )
    .pipe(Effect.provideService(CurrentActor, all), Effect.provide(harness.dbLayer)),
)
