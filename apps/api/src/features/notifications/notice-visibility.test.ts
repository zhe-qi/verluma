import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { beforeAll, vi } from 'vitest'

import { createNotice, getNoticeById, publishNotice, revokeNotice } from '#features/notices/service'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { RedisService, type RedisServiceShape } from '#infra/redis.layer'
import { invalidateCacheKeys, unreadSummaryCacheKey } from '#shared/cache'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub } from '#testing/stubs/index'
import { CreateNoticeInputSchema } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import { noticeReads, notices, userNotifications, users } from '@verluma/db/schema'

import {
  getMyVisibleNotice,
  getUnreadSummary,
  listMyVisibleNotices,
  scrollMyNotifications,
  scrollMyNotices,
  markMyNoticeRead,
} from './service.ts'

const id = (n: number) => '0195b4e2-0000-7000-8000-' + String(n).padStart(12, '0')
const member: AuthenticatedUser = {
  id: id(1),
  name: '收件人',
  email: null,
  isSuperAdmin: false,
  isDisabled: false,
  departmentId: id(10),
  departmentIds: [id(10), id(12)],
  roles: [id(20), id(21)].map((id) => ({
    id,
    code: id,
    permissions: [],
    dataScope: 'SELF_ONLY' as const,
    customDepartmentIds: [],
    scopeOverrides: [],
  })),
}
const all = id(30)
const byDepartment = id(31)
const byRole = id(32)

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it.effect('直接发布和草稿发布均在推送前刷新收件人的未读汇总，撤回后扣减', () =>
  Effect.gen(function* () {
    const db = yield* DbService
    const admin = yield* CurrentActor
    yield* db.use((d) =>
      d.insert(users).values([
        { id: member.id, username: 'member', name: member.name },
        { id: admin.id, username: 'admin', name: '发布人', isSuperAdmin: true },
      ]),
    )
    const redis = yield* RedisService
    // 模拟扫描在找到该用户前已达到上限。
    const unlink = vi
      .spyOn(redis, 'unlinkByPrefix')
      .mockReturnValue(Effect.succeed({ deletedCount: 1000, truncated: true }))
    const summary = getUnreadSummary().pipe(
      Effect.provideService(CurrentActor, member),
      Effect.provideService(DbService, db),
    )
    const received: number[] = []
    const hub = yield* SseHubService
    const onPublish = Effect.provideService(SseHubService, {
      ...hub,
      publishNotice: () =>
        summary.pipe(
          Effect.map(({ noticeUnreadCount }) => {
            received.push(noticeUnreadCount)
          }),
          Effect.orDie,
        ),
    })
    const input = CreateNoticeInputSchema.parse({ title: '通知', content: '正文' })
    assert.equal((yield* summary).noticeUnreadCount, 0)
    // 旧查询已读到零，在发布之后才回填。推送触发的请求不能等待它或复用旧结果。
    yield* invalidateCacheKeys(unreadSummaryCacheKey(member.id))
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const original = redis.getOrSetJson
    using delayed = vi
      .spyOn(redis, 'getOrSetJson')
      .mockImplementationOnce((key, schema, options, load) =>
        original(
          key,
          schema,
          options,
          load.pipe(
            Effect.tap(() =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ),
          ),
        ),
      )
    const prior = yield* Effect.forkChild(summary)
    yield* Deferred.await(started)
    const direct = yield* createNotice({ ...input, publishNow: true }).pipe(onPublish)
    yield* Deferred.succeed(release, undefined)
    assert.equal((yield* Fiber.join(prior)).noticeUnreadCount, 0)
    assert.equal((yield* summary).noticeUnreadCount, 1)
    assert.isAtLeast(delayed.mock.calls.length, 2)

    const draft = yield* createNotice(input)
    yield* publishNotice(draft.id, (yield* getNoticeById(draft.id)).version).pipe(onPublish)
    assert.equal(unlink.mock.calls.length, 0)
    assert.deepEqual(received, [1, 2])
    // 写版本失败时删除旧版本，读取共享状态失败时直接查库。
    using set = vi
      .spyOn(redis, 'set')
      .mockReturnValueOnce(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
    yield* revokeNotice(direct.id)
    assert.equal(set.mock.calls.length, 1)
    using get = vi
      .spyOn(redis, 'get')
      .mockReturnValueOnce(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
    assert.equal((yield* summary).noticeUnreadCount, 1)
    assert.isAtLeast(get.mock.calls.length, 1)
    assert.equal((yield* summary).noticeUnreadCount, 1)
  }).pipe(
    Effect.ensuring(Effect.promise(harness.truncateAllTables)),
    Effect.provideService(CurrentActor, { ...member, id: id(2), isSuperAdmin: true }),
    Effect.provide(
      Layer.mergeAll(
        harness.dbLayer,
        AuthzService.layer,
        auditLayerStub(),
        redisLayerStub(),
        SseHubService.layer(),
      ),
    ),
  ),
)

it.effect('同一账号的未读请求在途时，移出兼职部门后的请求不能复用旧受众的计数', () =>
  Effect.gen(function* () {
    // 事务内不会合并在途读取。先提交夹具，让每个请求独立查询。
    const db = yield* DbService
    yield* db.use((d) =>
      d.insert(users).values({ id: member.id, username: 'member', name: member.name }),
    )
    const publishedAt = yield* currentInstant
    yield* db.use((d) =>
      d.insert(notices).values({
        title: '本部门',
        content: '公告正文',
        status: 'published',
        publishedAt,
        targetScope: 'departments',
        targetDepartmentIds: [id(12)],
      }),
    )
    const redis = yield* RedisService
    const gate = yield* Deferred.make<void>()
    const delayed: RedisServiceShape = {
      ...redis,
      getOrSetJson: (key, schema, options, load) =>
        redis.getOrSetJson(key, schema, options, Deferred.await(gate).pipe(Effect.andThen(load))),
    }
    const request = (actor: AuthenticatedUser) =>
      Effect.forkChild(
        getUnreadSummary().pipe(
          Effect.provideService(CurrentActor, actor),
          Effect.provideService(RedisService, delayed),
        ),
        { startImmediately: true },
      )
    const previous = yield* request(member)
    const current = yield* request({ ...member, departmentIds: [id(10)] })
    yield* Deferred.succeed(gate, undefined)
    assert.equal((yield* Fiber.join(previous)).noticeUnreadCount, 1)
    assert.equal((yield* Fiber.join(current)).noticeUnreadCount, 0)
  }).pipe(
    Effect.provide(harness.dbLayer),
    Effect.provide(redisLayerStub()),
    Effect.ensuring(Effect.promise(harness.truncateAllTables)),
  ),
)

it.effect('收件箱列表、未读数、详情和已读回执仅允许有效账号访问受众内的已发布公告', () =>
  // 缓存命中必须在已提交数据上验证，事务中的未读统计只查当前连接。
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
      [{ ...member, departmentIds: [id(10), id(11)] }, [all, byDepartment, byRole, id(33)]],
      [{ ...member, departmentId: null, departmentIds: [] }, [all, byRole]],
      [{ ...member, roles: [] }, [all, byDepartment]],
      [{ ...member, departmentId: null, departmentIds: [], roles: [] }, [all]],
      [{ ...member, id: id(2) }, []],
      [{ ...member, id: id(3) }, []],
      [{ ...member, id: id(4) }, []],
    ] satisfies [AuthenticatedUser, string[]][]) {
      yield* checkInbox(expected).pipe(Effect.provideService(CurrentActor, actor))
    }
    assert.isEmpty(yield* db.use((d) => d.select().from(noticeReads)))
    const receipt = yield* markMyNoticeRead(byRole)
    assert.equal(receipt.noticeId, byRole)
    const summary = yield* getUnreadSummary()
    assert.deepEqual(summary, {
      personalUnreadCount: 0,
      noticeUnreadCount: 2,
      totalUnreadCount: 2,
    })
    using query = vi.spyOn(harness.pg, 'query')
    const reordered = {
      ...member,
      departmentIds: member.departmentIds!.toReversed(),
      roles: member.roles.toReversed(),
    }
    assert.deepEqual(
      yield* getUnreadSummary().pipe(Effect.provideService(CurrentActor, reordered)),
      summary,
    )
    assert.isEmpty(query.mock.calls)
    const hidden = yield* Effect.flip(
      markMyNoticeRead(byRole).pipe(Effect.provideService(CurrentActor, { ...member, roles: [] })),
    )
    assert.include(hidden, { code: 'NOT_FOUND', status: 404 })
  }).pipe(
    Effect.ensuring(Effect.promise(harness.truncateAllTables)),
    Effect.provideService(CurrentActor, member),
    Effect.provide(harness.dbLayer),
    Effect.provide(redisLayerStub()),
  ),
)

it.effect('滚动收件箱按时间与主键续读，插入新消息不重复，公告跨置顶边界并复核受众', () =>
  Effect.gen(function* () {
    const db = yield* DbService
    const now = yield* currentInstant
    yield* db.use((d) =>
      d.insert(users).values([
        { id: member.id, username: 'member', name: member.name },
        { id: id(2), username: 'other', name: '其他用户' },
      ]),
    )
    const message = { recipientId: member.id, title: '通知', content: '内容', createdAt: now }
    yield* db.use((d) =>
      d
        .insert(userNotifications)
        .values([
          ...[10, 11, 12].map((n) => ({ ...message, id: id(n) })),
          { ...message, id: id(13), readAt: now },
          { ...message, id: id(14), meta: { _inboxChannel: 'approval' } },
          { ...message, id: id(15), recipientId: id(2) },
        ]),
    )
    const notice = {
      title: '公告',
      content: '正文',
      status: 'published',
      publishedAt: now,
    } as const
    yield* db.use((d) =>
      d.insert(notices).values([
        { ...notice, id: all, isPinned: true, publishedAt: null },
        { ...notice, id: byDepartment, isPinned: true },
        { ...notice, id: byRole },
        { ...notice, id: id(33), targetScope: 'roles', targetRoleIds: [id(99)] },
      ]),
    )
    const input = {
      page: 1,
      pageSize: 2,
      sortOrder: 'desc',
      unreadOnly: true,
      sortBy: 'createdAt',
    } as const
    const noticeInput = { ...input, sortBy: 'publishedAt' } as const
    using query = vi.spyOn(harness.pg, 'query')
    const first = yield* scrollMyNotifications(input, null)
    assert.deepEqual(
      first.items.map((row) => row.id),
      [id(12), id(11)],
    )
    yield* db.use((d) => d.insert(userNotifications).values({ ...message, id: id(16) }))
    query.mockClear()
    const last = yield* scrollMyNotifications(input, first.nextCursor)
    assert.deepEqual(
      last.items.map((row) => row.id),
      [id(10)],
    )
    assert.isNull(last.nextCursor)
    const head = yield* scrollMyNotices({ ...noticeInput, pageSize: 1 }, null)
    const afterNull = yield* scrollMyNotices(noticeInput, head.nextCursor)
    assert.deepEqual(
      afterNull.items.map((row) => row.id),
      [byDepartment, byRole],
    )
    const pinned = yield* scrollMyNotices(noticeInput, null)
    assert.deepEqual(
      pinned.items.map((row) => row.id),
      [all, byDepartment],
    )
    const rest = yield* scrollMyNotices(noticeInput, pinned.nextCursor)
    assert.deepEqual(
      rest.items.map((row) => row.id),
      [byRole],
    )
    assert.isNull(rest.nextCursor)
    assert.lengthOf(query.mock.calls, 5)
    for (const [text] of query.mock.calls) {
      assert.notMatch(text, /count\s*\(|\boffset\b/iu)
    }
    assert.equal(
      (yield* Effect.flip(scrollMyNotifications(input, pinned.nextCursor))).code,
      'INVALID_CURSOR',
    )
    assert.equal(
      (yield* Effect.flip(scrollMyNotices(noticeInput, 'invalid'))).code,
      'INVALID_CURSOR',
    )
  }).pipe(
    Effect.ensuring(Effect.promise(harness.truncateAllTables)),
    Effect.provideService(CurrentActor, member),
    Effect.provide(harness.dbLayer),
  ),
)
