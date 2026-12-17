import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { instantToDate } from '@verluma/db/columns'
import { noticeReads, notices, users } from '@verluma/db/schema'

import {
  getMyVisibleNotice,
  getUnreadSummary,
  listMyVisibleNotices,
  markMyNoticeRead,
} from './service.ts'

const id = (n: number) => '0195b4e2-0000-7000-8000-' + String(n).padStart(12, '0')
const member: AuthenticatedUser = {
  id: id(1),
  name: '收件人',
  email: null,
  isSuperAdmin: false,
  isDisabled: false,
  dataScope: 'SELF_ONLY',
  visibleDepartmentIds: [],
  departmentId: id(10),
  roles: [id(20), id(21)].map((id) => ({ id, code: id, permissions: [] })),
}
const all = id(30)
const byDepartment = id(31)
const byRole = id(32)

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it.effect('收件箱列表、未读数、详情和已读回执仅允许有效账号访问受众内的已发布公告', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const now = yield* currentInstant
        yield* db.use((d) =>
          d.insert(users).values([
            { id: member.id, username: 'member', name: member.name },
            { id: id(2), username: 'disabled', name: '停用', status: 'disabled' },
            { id: id(3), username: 'deleted', name: '已删除', deletedAt: instantToDate(now) },
          ]),
        )
        const base = { status: 'published', publishedAt: now, content: '公告正文' } as const
        // 部门和角色来自认证上下文，固定 ID 使双方都只有第二项角色相交。
        const rows = [
          { ...base, id: all, title: '全员' },
          {
            ...base,
            id: byDepartment,
            title: '本部门',
            targetScope: 'departments',
            targetDepartmentIds: [id(11), id(10)],
          },
          {
            ...base,
            id: byRole,
            title: '第二角色',
            targetScope: 'roles',
            targetRoleIds: [id(22), id(21)],
          },
          {
            ...base,
            id: id(33),
            title: '其他部门',
            targetScope: 'departments',
            targetDepartmentIds: [id(11)],
            // 非当前范围的残留 ID 即使命中，也不能扩大受众。
            targetRoleIds: [id(21)],
          },
          {
            ...base,
            id: id(34),
            title: '其他角色',
            targetScope: 'roles',
            targetRoleIds: [id(22)],
            targetDepartmentIds: [id(10)],
          },
          { ...base, id: id(35), title: '草稿', status: 'draft', publishedAt: null },
          { ...base, id: id(36), title: '撤回', status: 'revoked', revokedAt: now },
          { ...base, id: id(37), title: '软删除', deletedAt: now },
        ] satisfies (typeof notices.$inferInsert)[]
        yield* db.use((d) => d.insert(notices).values(rows))

        const checkInbox = Effect.fnUntraced(function* (expected: string[]) {
          const page = yield* listMyVisibleNotices({
            page: 1,
            pageSize: 20,
            sortBy: 'publishedAt',
            sortOrder: 'desc',
          })
          assert.sameMembers(
            page.items.map((item) => item.id),
            expected,
          )
          assert.equal(page.pagination.total, expected.length)
          assert.equal((yield* getUnreadSummary()).noticeUnreadCount, expected.length)
          for (const { id } of rows) {
            if (expected.includes(id)) {
              assert.deepEqual(yield* getMyVisibleNotice(id), { content: base.content })
              continue
            }
            const missing = { code: 'NOT_FOUND', status: 404 } as const
            assert.include(yield* Effect.flip(getMyVisibleNotice(id)), missing)
            assert.include(yield* Effect.flip(markMyNoticeRead(id)), missing)
          }
        })
        for (const [actor, expected] of [
          [member, [all, byDepartment, byRole]],
          [{ ...member, departmentId: null }, [all, byRole]],
          [{ ...member, roles: [] }, [all, byDepartment]],
          [{ ...member, departmentId: null, roles: [] }, [all]],
          [{ ...member, id: id(2) }, []],
          [{ ...member, id: id(3) }, []],
          [{ ...member, id: id(4) }, []],
        ] satisfies [AuthenticatedUser, string[]][]) {
          yield* checkInbox(expected).pipe(Effect.provideService(CurrentActor, actor))
        }
        assert.isEmpty(yield* db.use((d) => d.select().from(noticeReads)))
        const receipt = yield* markMyNoticeRead(byRole)
        assert.equal(receipt.noticeId, byRole)
        assert.equal((yield* getUnreadSummary()).noticeUnreadCount, 2)
      }),
    )
    .pipe(Effect.provideService(CurrentActor, member), Effect.provide(harness.dbLayer)),
)
