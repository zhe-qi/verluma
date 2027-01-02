import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it } from '@effect/vitest'
import { inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { listLoginLogs } from '#features/audit-logs/service'
import { updateProfile } from '#features/auth/service'
import { createDepartment, removeDepartment, updateDepartment } from '#features/departments/service'
import { createNotice, updateNotice } from '#features/notices/service'
import { createParam, removeParam, updateParam } from '#features/params/service'
import { listRoleMembers } from '#features/roles/service'
import { getUserById, listUsers } from '#features/users/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { storageLayerStub } from '#testing/stubs/index'
import { auditLogs, loginLogs } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '测试管理员',
  email: null,
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: null,
  roles: [],
}
let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  await seedDatabase(drizzle({ client: harness.pg }))
})
afterAll(() => harness.close())

it.effect('管理操作的数据查询次数含审计写入，排除事务控制语句', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const query = vi.spyOn(harness.pg, 'query')
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
        const checkQueryLimit = (operation: string, limit: number) => {
          const count = query.mock.calls.filter(([sql]) =>
            /^\s*(?:select|insert|update|delete|with)\b/i.test(sql),
          ).length
          query.mockClear()
          assert.isAtMost(count, limit, operation)
        }
        const defaults = { page: 1, pageSize: 1, sortBy: 'createdAt', sortOrder: 'desc' } as const
        const first = yield* listUsers(defaults)
        assert.lengthOf(first.items, 1)
        assert.isAbove(first.pagination.total, 1)
        assert.notMatch(query.mock.calls[0]![0], /count\(\*\)\s*over/i)
        checkQueryLimit('全量用户首页', 2)
        const self = yield* listUsers({ ...defaults, pageSize: 20 }).pipe(
          Effect.provideService(CurrentActor, {
            ...actor,
            id: SEED_IDS.userMember,
            isSuperAdmin: false,
            roles: [
              {
                id: SEED_IDS.roleMember,
                code: 'member',
                permissions: ['user:read'],
                dataScope: 'SELF_ONLY',
                customDepartmentIds: [],
                scopeOverrides: [],
              },
            ],
          }),
        )
        assert.deepEqual(
          self.items.map((item) => item.id),
          [SEED_IDS.userMember],
        )
        assert.strictEqual(self.pagination.total, 1)
        checkQueryLimit('本人范围的用户列表与计数', 2)
        const empty = yield* listUsers({ ...defaults, page: first.pagination.total + 1 })
        assert.isEmpty(empty.items)
        assert.strictEqual(empty.pagination.total, first.pagination.total)
        checkQueryLimit('全量用户越界', 2)
        const members = yield* listRoleMembers({
          id: SEED_IDS.roleMember,
          page: 1,
          pageSize: 20,
          sortBy: 'assignedAt',
          sortOrder: 'asc',
        })
        assert.isAbove(members.items.length, 0)
        checkQueryLimit('角色成员列表', 2)
        const user = yield* getUserById(SEED_IDS.userMember)
        assert.include(user.roleIds, SEED_IDS.roleMember)
        checkQueryLimit('用户详情', 2)
        const profile = yield* updateProfile({ name: '改名后' })
        assert.equal(profile.name, '改名后')
        checkQueryLimit('个人资料更新', 3)
        const department = yield* createDepartment({
          code: 'query_cost',
          name: '查询测试',
          status: 'active',
          sortOrder: 0,
        })
        assert.isEmpty(department.leaders)
        // 含事务内锁操作者行、角色行与重载主体（+3 SQL），防止并发撤权写入
        checkQueryLimit('无负责人部门创建', 5)
        const withLeader = yield* updateDepartment({
          id: department.id,
          leaderUserIds: [actor.id, SEED_IDS.userMember],
        })
        assert.deepEqual(withLeader.leaders, [
          { id: actor.id, name: profile.name },
          { id: SEED_IDS.userMember, name: '研发成员' },
        ])
        // 锁后读取旧负责人，批量校验候选人并写入关联表，查询次数不随人数增加。
        checkQueryLimit('更新部门负责人', 9)
        const blocked = yield* Effect.flip(removeDepartment(SEED_IDS.deptHq))
        assert.equal(blocked.code, 'DEPENDENCY_IN_USE')
        checkQueryLimit('有子部门时拒绝删除', 7)
        const draft = yield* createNotice({
          title: '草稿',
          content: '内容',
          noticeType: 'maintenance',
          targetScope: 'all',
          targetDepartmentIds: [],
          targetRoleIds: [],
          isPinned: false,
          publishNow: false,
        })
        assert.equal(draft.status, 'draft')
        checkQueryLimit('草稿创建', 5)
        const edited = yield* updateNotice({ id: draft.id, title: '修改后' })
        assert.deepEqual(edited, { ...draft, title: '修改后', updatedAt: edited.updatedAt })
        checkQueryLimit('草稿编辑', 7)
        const param = {
          key: 'cost.param',
          name: '测试',
          value: '1',
          valueType: 'number',
          isReadonly: false,
          isPublic: false,
        } as const
        const removable = yield* createParam(param)
        const readonly = yield* createParam({ ...param, key: 'cost.readonly', isReadonly: true })
        query.mockClear()
        assert.isTrue((yield* removeParam(removable.id)).deleted)
        checkQueryLimit('参数删除', 2)
        assert.equal(
          (yield* Effect.flip(
            updateParam({ id: readonly.id, expectedUpdatedAt: readonly.updatedAt, value: '2' }),
          )).code,
          'IMMUTABLE_RESOURCE',
        )
        checkQueryLimit('只读参数更新', 1)

        // 在计数区间外核对实际落库的审计，漏写审计也会减少 SQL。
        const db = yield* DbService
        const events = yield* db.use((d) =>
          d
            .select({
              action: auditLogs.action,
              resourceType: auditLogs.resourceType,
              resourceId: auditLogs.resourceId,
            })
            .from(auditLogs)
            .where(
              inArray(auditLogs.resourceId, [actor.id, department.id, draft.id, removable.id]),
            ),
        )
        assert.isNotEmpty(query.mock.calls, '计数器应捕获审计验证查询')
        assert.includeDeepMembers(events, [
          { action: 'auth:update-profile', resourceType: 'user', resourceId: actor.id },
          { action: 'department:create', resourceType: 'department', resourceId: department.id },
          { action: 'department:update', resourceType: 'department', resourceId: department.id },
          { action: 'notice:create', resourceType: 'notice', resourceId: draft.id },
          { action: 'notice:update', resourceType: 'notice', resourceId: draft.id },
          { action: 'param:delete', resourceType: 'param', resourceId: removable.id },
        ])
      }).pipe(Effect.scoped),
    )
    .pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          storageLayerStub(),
          EnvService.layer({
            ...defaults,
            NODE_ENV: 'test',
          }),
          AuthzService.layer,
          AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
        ),
      ),
    ),
)

it.effect('部门范围包含本人，登录日志按状态和本人过滤后分页，越界仍返回精确总数', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const member = SEED_IDS.userMember
        const base = {
          username: 'query-cost',
          userId: member,
          createdAt: Temporal.Instant.fromEpochMilliseconds(1_750_000_000_000),
          eventType: 'login_success',
          status: 'success',
        } as const
        yield* db.use((d) =>
          d.insert(loginLogs).values([
            { ...base, traceId: 'a' },
            { ...base, traceId: 'b' },
            { ...base, traceId: 'c', status: 'failed', eventType: 'login_failed' },
            { ...base, traceId: 'd', userId: actor.id },
          ]),
        )
        const query = vi.spyOn(harness.pg, 'query')
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
        const page = { page: 1, pageSize: 2, sortBy: 'createdAt', sortOrder: 'desc' } as const
        const users = yield* listUsers(page).pipe(
          Effect.provideService(CurrentActor, {
            ...actor,
            isSuperAdmin: false,
            roles: [
              {
                id: SEED_IDS.roleMember,
                code: 'member',
                permissions: ['user:read'],
                dataScope: 'CUSTOM',
                customDepartmentIds: [SEED_IDS.deptRd],
                scopeOverrides: [],
              },
            ],
          }),
        )
        assert.sameMembers(
          users.items.map((user) => user.id),
          [member, actor.id],
        )
        assert.equal(users.pagination.total, 2)
        assert.lengthOf(query.mock.calls, 2)
        const read = (pageNumber: number, pageSize: number) =>
          listLoginLogs({ ...page, page: pageNumber, pageSize, status: 'success' }).pipe(
            Effect.provideService(CurrentActor, {
              ...actor,
              id: member,
              isSuperAdmin: false,
              roles: [
                {
                  id: SEED_IDS.roleMember,
                  code: 'member',
                  permissions: ['audit:read'],
                  dataScope: 'SELF_ONLY',
                  customDepartmentIds: [],
                  scopeOverrides: [],
                },
              ],
            }),
          )
        query.mockClear()
        const full = yield* read(1, 2)
        assert.sameMembers(
          full.items.map((row) => row.traceId),
          ['a', 'b'],
        )
        assert.equal(full.pagination.total, 2)
        assert.lengthOf(query.mock.calls, 1)
        for (const number of [1, 2, 3]) {
          query.mockClear()
          const result = yield* read(number, 1)
          assert.deepEqual(result.items, full.items.slice(number - 1, number))
          assert.equal(result.pagination.total, 2)
          assert.lengthOf(query.mock.calls, number === 3 ? 2 : 1)
        }
      }).pipe(Effect.scoped),
    )
    .pipe(Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer))),
)
