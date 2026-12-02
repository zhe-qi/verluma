import { assert, it } from '@effect/vitest'
import { inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { updateProfile } from '#features/auth/service'
import { createDepartment, removeDepartment, updateDepartment } from '#features/departments/service'
import { createNotice, updateNotice } from '#features/notices/service'
import { createParam, removeParam, updateParam } from '#features/params/service'
import { listRoleMembers } from '#features/roles/service'
import { getUserById } from '#features/users/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLogs } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '测试管理员',
  email: null,
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: null,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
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
        assert.isNull(department.leaderUserName)
        checkQueryLimit('无负责人部门创建', 2)
        const withLeader = yield* updateDepartment({ id: department.id, leaderUserId: actor.id })
        assert.equal(withLeader.leaderUserName, profile.name)
        checkQueryLimit('更新部门负责人', 4)
        const blocked = yield* Effect.flip(removeDepartment(SEED_IDS.deptHq))
        assert.equal(blocked.code, 'DEPENDENCY_IN_USE')
        checkQueryLimit('有子部门时拒绝删除', 3)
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
        checkQueryLimit('草稿创建', 2)
        const edited = yield* updateNotice({ id: draft.id, title: '修改后' })
        assert.deepEqual(edited, { ...draft, title: '修改后', updatedAt: edited.updatedAt })
        checkQueryLimit('草稿编辑', 4)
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
          (yield* Effect.flip(updateParam({ id: readonly.id, value: '2' }))).code,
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
          AuthzService.layer,
          AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
        ),
      ),
    ),
)
