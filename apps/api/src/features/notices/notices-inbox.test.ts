import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { createExportJob, executeExportJob } from '#features/exports/service'
import {
  getMyVisibleNotice,
  getUnreadSummary,
  listMyNotifications,
  listMyVisibleNotices,
  markAllMyNotificationsRead,
  markMyNoticeRead,
  markMyNotificationRead,
} from '#features/notifications/service'
import { resetUserPassword } from '#features/users/service'
import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { InboxService } from '#infra/inbox.layer'
import { SessionStoreService } from '#infra/session-store'
import { CsvService } from '#infra/table-capabilities'
import { type AppError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, hatchetLayerStub, storageLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import { CreateNoticeInputSchema } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  departments,
  noticeReads,
  notices,
  roles,
  userDepartments,
  userNotifications,
  userRoles,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleManifest } from './module.ts'
import { findNoticeTargetUserIdsRepo } from './repo.ts'
import {
  createNotice,
  getNoticeById,
  listNotices,
  publishNotice,
  removeNotice,
  revokeNotice,
  updateNotice,
} from './service.ts'

describe('通知公告与站内信中心集成测试（PGlite + SSE + 业务联动）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness({ rollbackIsolationLevel: 'repeatable read' })
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function makeSuperAdmin(): AuthenticatedUser {
    return {
      id: SEED_IDS.userSuperAdmin,
      email: 'admin@verluma.dev',
      name: '系统超管',
      departmentId: SEED_IDS.deptHq,
      departmentIds: [SEED_IDS.deptHq],
      isSuperAdmin: true,
      isDisabled: false,
      roles: [
        {
          id: SEED_IDS.roleSuperAdmin,
          dataScope: 'ALL',
          customDepartmentIds: [],
          scopeOverrides: [],
          code: 'super_admin',
          permissions: ['notice:read', 'notice:write', 'user:write', 'export:create', 'dict:read'],
        },
      ],
    }
  }

  function makeMember(): AuthenticatedUser {
    return {
      id: SEED_IDS.userMember,
      email: 'member@verluma.dev',
      name: '研发成员',
      departmentId: SEED_IDS.deptRd,
      departmentIds: [SEED_IDS.deptRd],
      isSuperAdmin: false,
      isDisabled: false,
      roles: [
        {
          id: SEED_IDS.roleMember,
          code: 'member',
          permissions: ['dict:read'],
          dataScope: 'SELF_ONLY',
          customDepartmentIds: [],
          scopeOverrides: [],
        },
      ],
    }
  }

  function makeContext(actor: AuthenticatedUser): RequestContext {
    return {
      traceId: 'trace-notices-inbox-test',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: 'sess-notices-test',
      user: actor,
    }
  }

  function buildTestLayer(auditSink?: AuditLogInput[]) {
    const sseLayer = SseHubService.layer({
      subscribeBroadcast: false,
      filterNoticeRecipients: moduleManifest.contributes.sseNoticeAudience,
    }).pipe(Layer.provide(harness.dbLayer))
    const inboxLayer = InboxService.layerLive.pipe(
      Layer.provide(Layer.mergeAll(harness.dbLayer, sseLayer)),
    )
    return Layer.mergeAll(
      harness.dbLayer,
      sseLayer,
      inboxLayer,
      AuthzService.layer,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      auditLayerStub(auditSink),
      hatchetLayerStub(),
      storageLayerStub(),
      CsvService.layer,
    )
  }

  function expectAppErrorCode(exit: Exit.Exit<unknown, AppError>, expectedCode: string) {
    assert.isTrue(Exit.isFailure(exit))
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause) as AppError
      assert.strictEqual(failure.code, expectedCode)
    }
  }

  it.effect('请求进入后撤销公告写权限，五个写入口均拒绝且不写公告或审计', () => {
    const audit: AuditLogInput[] = []
    const actor: AuthenticatedUser = {
      ...makeMember(),
      roles: [{ ...makeMember().roles[0]!, permissions: ['notice:write'] }],
    }
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = randomUUID()
          const publishedId = randomUUID()
          yield* db.use((d) =>
            d.insert(notices).values([
              { id, title: '草稿', content: '原文' },
              {
                id: publishedId,
                title: '已发布',
                content: '原文',
                status: 'published',
                publishedAt: sql`now()`,
              },
            ]),
          )
          const snapshot = db.use((d) => d.select().from(notices).orderBy(notices.id))
          const before = yield* snapshot
          const input = CreateNoticeInputSchema.parse({ title: '撤权后创建', content: '正文' })
          for (const operation of [
            createNotice(input).pipe(Effect.asVoid),
            updateNotice({ id, title: '撤权后更新' }).pipe(Effect.asVoid),
            publishNotice(id, 'a'.repeat(64)).pipe(Effect.asVoid),
            revokeNotice(publishedId).pipe(Effect.asVoid),
            removeNotice(id).pipe(Effect.asVoid),
          ]) {
            const result = yield* Effect.exit(operation)
            assert(Exit.isFailure(result))
            assert.include(Cause.squash(result.cause), { code: 'FORBIDDEN', status: 403 })
          }
          assert.deepEqual(yield* snapshot, before)
          assert.isEmpty(audit)
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provideService(CurrentRequestContext, makeContext(actor)),
        Effect.provide(buildTestLayer(audit)),
      )
  })

  it.effect('公告状态机原子跃迁、非草稿禁止编辑、已发布禁止删除且全流程写审计', () =>
    Effect.gen(function* () {
      const auditSink: AuditLogInput[] = []
      const admin = makeSuperAdmin()

      yield* harness
        .runInRollbackTx(({ flushAfterCommit }) =>
          Effect.gen(function* () {
            const sseHub = yield* SseHubService
            const adminEvents: SseEventMessage[] = []
            const unsub = sseHub.subscribe(admin.id, (msg) => adminEvents.push(msg))

            return yield* Effect.gen(function* () {
              const draft = yield* createNotice({
                title: '系统升级维护通知',
                content: '将于本周六凌晨 02:00 进行例行维护。',
                noticeType: 'maintenance',
                targetScope: 'all',
                targetDepartmentIds: [],
                targetRoleIds: [],
                isPinned: true,
                publishNow: false,
              })
              assert.strictEqual(draft.status, 'draft')
              assert.isNull(draft.publishedAt)
              assert.strictEqual(draft.readCount, 0)

              const opened = yield* getNoticeById(draft.id)
              const edited = yield* updateNotice({
                id: draft.id,
                expectedVersion: opened.version,
                title: '系统升级维护通知（已修订）',
              })
              assert.strictEqual(edited.title, '系统升级维护通知（已修订）')

              const stale = yield* Effect.exit(
                updateNotice({
                  id: draft.id,
                  expectedVersion: opened.version,
                  title: draft.title,
                  isPinned: false,
                }),
              )
              expectAppErrorCode(stale, 'OPTIMISTIC_LOCK_CONFLICT')
              const persisted = yield* getNoticeById(draft.id)
              assert.strictEqual(persisted.title, edited.title)
              assert.isTrue(persisted.isPinned)

              // 草稿不可直接撤回 -> 409
              const revokeDraftExit = yield* Effect.exit(revokeNotice(draft.id))
              expectAppErrorCode(revokeDraftExit, 'STATE_TRANSITION_CONFLICT')

              const outdated = yield* Effect.exit(publishNotice(draft.id, opened.version))
              expectAppErrorCode(outdated, 'OPTIMISTIC_LOCK_CONFLICT')
              assert.strictEqual((yield* getNoticeById(draft.id)).status, 'draft')
              yield* flushAfterCommit
              assert.isEmpty(adminEvents)
              assert.isFalse(auditSink.some(({ action }) => action === 'notice:publish'))

              // 发布草稿 -> published，提交后推送 notice.published SSE
              const published = yield* publishNotice(draft.id, persisted.version)
              assert.strictEqual(published.status, 'published')
              assert.isNotNull(published.publishedAt)
              assert.strictEqual(published.publisherId, admin.id)
              assert.strictEqual(adminEvents.length, 0)

              yield* flushAfterCommit
              assert.strictEqual(adminEvents.length, 1)
              assert.strictEqual(adminEvents[0]?.event, 'notice.published')
              assert.strictEqual(adminEvents[0]?.data.noticeId, draft.id)
              const byContent = yield* listNotices({
                page: 1,
                pageSize: 20,
                sortBy: 'createdAt',
                sortOrder: 'desc',
                keyword: '例行维护',
              })
              assert.deepStrictEqual(
                byContent.items.map((item) => item.id),
                [draft.id],
              )
              assert.notProperty(byContent.items[0], 'content')

              // 重复发布 -> 409
              const republishExit = yield* Effect.exit(publishNotice(draft.id, persisted.version))
              expectAppErrorCode(republishExit, 'STATE_TRANSITION_CONFLICT')

              // 已发布公告禁止编辑 -> 409
              const editPublishedExit = yield* Effect.exit(
                updateNotice({ id: draft.id, title: '越权编辑已发布公告' }),
              )
              expectAppErrorCode(editPublishedExit, 'STATE_TRANSITION_CONFLICT')

              // 已发布公告禁止直接删除 -> 409
              const deletePublishedExit = yield* Effect.exit(removeNotice(draft.id))
              expectAppErrorCode(deletePublishedExit, 'STATE_TRANSITION_CONFLICT')

              // 撤回 -> revoked，然后允许软删除
              const revoked = yield* revokeNotice(draft.id)
              assert.strictEqual(revoked.status, 'revoked')
              assert.isNotNull(revoked.revokedAt)
              expectAppErrorCode(yield* Effect.exit(getMyVisibleNotice(draft.id)), 'NOT_FOUND')

              // 已撤回公告禁止编辑 -> 409
              const editRevokedExit = yield* Effect.exit(
                updateNotice({ id: draft.id, title: '尝试修改已撤回公告' }),
              )
              expectAppErrorCode(editRevokedExit, 'STATE_TRANSITION_CONFLICT')

              const deleted = yield* removeNotice(draft.id)
              assert.deepStrictEqual(deleted, { id: draft.id, deleted: true })

              const afterDeleteExit = yield* Effect.exit(getNoticeById(draft.id))
              expectAppErrorCode(afterDeleteExit, 'NOT_FOUND')

              assert.deepStrictEqual(
                auditSink.map((a) => a.action),
                [
                  'notice:create',
                  'notice:update',
                  'notice:publish',
                  'notice:revoke',
                  'notice:delete',
                ],
              )
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  unsub?.()
                }),
              ),
            )
          }),
        )
        .pipe(
          Effect.provideService(CurrentRequestContext, makeContext(admin)),
          Effect.provideService(CurrentActor, admin),
          Effect.provide(buildTestLayer(auditSink)),
        )
    }),
  )

  it.effect('发布时拒绝已停用部门和已软删角色，公告仍为草稿且不产生发布审计', () => {
    const admin = makeSuperAdmin()
    const auditSink: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const draftInput = {
            title: '定向草稿',
            content: '发布时复核受众',
            noticeType: 'announcement',
            isPinned: false,
            publishNow: false,
          } as const
          const departmentDraft = yield* createNotice({
            ...draftInput,
            targetScope: 'departments',
            targetDepartmentIds: [SEED_IDS.deptRd],
            targetRoleIds: [],
          })
          const roleDraft = yield* createNotice({
            ...draftInput,
            targetScope: 'roles',
            targetDepartmentIds: [],
            targetRoleIds: [SEED_IDS.roleMember],
          })
          const opened = yield* getNoticeById(roleDraft.id)
          yield* updateNotice({ id: roleDraft.id, targetRoleIds: [SEED_IDS.roleSuperAdmin] })
          const stale = yield* Effect.exit(publishNotice(roleDraft.id, opened.version))
          expectAppErrorCode(stale, 'OPTIMISTIC_LOCK_CONFLICT')
          yield* updateNotice({ id: roleDraft.id, targetRoleIds: [SEED_IDS.roleMember] })
          const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
          yield* db.use((d) =>
            d
              .update(departments)
              .set({ status: 'disabled' })
              .where(eq(departments.id, SEED_IDS.deptRd)),
          )
          yield* db.use((d) =>
            d.update(roles).set({ deletedAt: now }).where(eq(roles.id, SEED_IDS.roleMember)),
          )
          for (const [draft, resource] of [
            [departmentDraft, '目标部门'],
            [roleDraft, '目标角色'],
          ] as const) {
            const error = yield* Effect.flip(
              publishNotice(draft.id, (yield* getNoticeById(draft.id)).version),
            )
            assert.strictEqual(error.status, 404)
            assert.strictEqual(error.code, 'NOT_FOUND')
            assert.deepEqual(error.params, { resource })
            const persisted = yield* getNoticeById(draft.id)
            assert.strictEqual(persisted.status, 'draft')
            assert.isNull(persisted.publishedAt)
          }
          assert.deepEqual(
            auditSink.map((entry) => entry.action),
            ['notice:create', 'notice:create', 'notice:update', 'notice:update'],
          )
        }),
      )
      .pipe(Effect.provideService(CurrentActor, admin), Effect.provide(buildTestLayer(auditSink)))
  })

  it.effect('同一时刻的站内信按主键随时间排序方向分页', () => {
    const member = makeMember()
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const createdAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
          const ids = [randomUUID(), randomUUID(), randomUUID()].sort()
          yield* db.use((d) =>
            d.insert(userNotifications).values(
              ids.map((id) => ({
                id,
                recipientId: member.id,
                title: '排序测试',
                content: '发送时间相同',
                createdAt,
              })),
            ),
          )
          const input = { page: 1, pageSize: 2, sortBy: 'createdAt' } as const
          const ascending = yield* listMyNotifications({ ...input, sortOrder: 'asc' })
          const descending = yield* listMyNotifications({ ...input, sortOrder: 'desc' })
          assert.deepEqual(
            ascending.items.map(({ id }) => id),
            ids.slice(0, 2),
          )
          assert.deepEqual(
            descending.items.map(({ id }) => id),
            ids.toReversed().slice(0, 2),
          )
        }),
      )
      .pipe(Effect.provideService(CurrentActor, member), Effect.provide(harness.dbLayer))
  })

  it.effect('同一在线成员同时命中多个角色只返回一次，不含其他离线成员', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .insert(userRoles)
              .values({ userId: SEED_IDS.userMember, roleId: SEED_IDS.roleDeptManager })
              .onConflictDoNothing(),
          )
          const ids = yield* findNoticeTargetUserIdsRepo(
            'roles',
            [],
            [SEED_IDS.roleMember, SEED_IDS.roleDeptManager, SEED_IDS.roleSuperAdmin],
            [SEED_IDS.userMember],
          )
          assert.deepStrictEqual(ids, [SEED_IDS.userMember])
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('提交后 SSE 排除已停用或已软删角色，纯内容 PATCH 保留既有受众', () => {
    const admin = makeSuperAdmin()
    return harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const db = yield* DbService
          const sse = yield* SseHubService
          const deliveries: SseEventMessage[] = []
          const stopAdmin = sse.subscribe(admin.id, (event) => deliveries.push(event))
          const stopMember = sse.subscribe(SEED_IDS.userMember, (event) => deliveries.push(event))
          const targets = [SEED_IDS.roleMember, SEED_IDS.roleSuperAdmin]

          yield* Effect.gen(function* () {
            const input = {
              title: '定向公告',
              content: '仅角色成员可见',
              noticeType: 'announcement' as const,
              targetScope: 'roles' as const,
              targetDepartmentIds: [],
              targetRoleIds: targets,
              isPinned: false,
            }
            yield* createNotice({ ...input, publishNow: true })
            const draft = yield* createNotice({ ...input, publishNow: false })
            const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
            yield* db.use((d) =>
              d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, SEED_IDS.roleMember)),
            )
            yield* db.use((d) =>
              d.update(roles).set({ deletedAt: now }).where(eq(roles.id, SEED_IDS.roleSuperAdmin)),
            )

            yield* flushAfterCommit
            assert.isEmpty(deliveries)

            const statements: string[] = []
            const tracked = DbService.of({
              ...db,
              use: (run) =>
                db.use((d) => {
                  const query = run(d)
                  if ('toSQL' in query && typeof query.toSQL === 'function') {
                    statements.push(query.toSQL().sql)
                  }
                  return query
                }),
            })
            const edited = yield* updateNotice({ id: draft.id, title: '仅修改标题' }).pipe(
              Effect.provideService(DbService, tracked),
            )
            assert.sameMembers(edited.targetRoleIds, targets)
            assert.strictEqual(edited.targetScope, 'roles')
            const select = statements.find((stmt) => stmt.includes('for update'))
            assert.include(select, 'for update of "notices"')
            const update = statements.find((stmt) => stmt.startsWith('update "notices"'))
            assert.isDefined(update)
            // RETURNING 包含完整公告，这里只检查实际赋值的列。
            assert.notMatch(
              update!,
              /"(?:target_role_ids|target_department_ids|target_scope)"\s*=/i,
            )
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                stopAdmin?.()
                stopMember?.()
              }),
            ),
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, makeContext(admin)),
        Effect.provideService(CurrentActor, admin),
        Effect.provide(buildTestLayer()),
      )
  })

  it.effect('公告按全员/部门/角色精准过滤与 SSE 定向推送，且已读回执严格幂等并驱动已读人数', () =>
    Effect.gen(function* () {
      const admin = makeSuperAdmin()
      const member = makeMember()

      yield* harness
        .runInRollbackTx(({ flushAfterCommit }) =>
          Effect.gen(function* () {
            const sseHub = yield* SseHubService
            const adminEvents: SseEventMessage[] = []
            const memberEvents: SseEventMessage[] = []
            const unsubAdmin = sseHub.subscribe(admin.id, (msg) => adminEvents.push(msg))
            const unsubMember = sseHub.subscribe(member.id, (msg) => memberEvents.push(msg))

            return yield* Effect.gen(function* () {
              const withAdmin = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                eff.pipe(
                  Effect.provideService(CurrentRequestContext, makeContext(admin)),
                  Effect.provideService(CurrentActor, admin),
                )
              const withMember = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                eff.pipe(
                  Effect.provideService(CurrentRequestContext, makeContext(member)),
                  Effect.provideService(CurrentActor, member),
                )

              // 1. 全员公告（非置顶）
              const allNotice = yield* withAdmin(
                createNotice({
                  title: '全员公告',
                  content: '所有成员可见',
                  noticeType: 'announcement',
                  targetScope: 'all',
                  targetDepartmentIds: [],
                  targetRoleIds: [],
                  isPinned: false,
                  publishNow: true,
                }),
              )

              // 2. 研发中心部门定向公告（置顶）—— member 在 deptRd，admin 在 deptHq
              const rdNotice = yield* withAdmin(
                createNotice({
                  title: '研发中心专项通知',
                  content: '仅研发中心成员可见',
                  noticeType: 'security',
                  targetScope: 'departments',
                  targetDepartmentIds: [SEED_IDS.deptRd],
                  targetRoleIds: [],
                  isPinned: true,
                  publishNow: true,
                }),
              )

              // 3. 运营中心部门定向公告 —— member 不可见
              const opsNotice = yield* withAdmin(
                createNotice({
                  title: '运营中心专项通知',
                  content: '仅运营中心成员可见',
                  noticeType: 'announcement',
                  targetScope: 'departments',
                  targetDepartmentIds: [SEED_IDS.deptOps],
                  targetRoleIds: [],
                  isPinned: false,
                  publishNow: true,
                }),
              )

              // 4. 仅超管角色定向公告 —— member 不可见
              const adminRoleNotice = yield* withAdmin(
                createNotice({
                  title: '超管安全审计通告',
                  content: '仅超级管理员角色可见',
                  noticeType: 'security',
                  targetScope: 'roles',
                  targetDepartmentIds: [],
                  targetRoleIds: [SEED_IDS.roleSuperAdmin],
                  isPinned: false,
                  publishNow: true,
                }),
              )

              // 5. 草稿公告 —— 任何人在收件箱均不可见
              const draftNotice = yield* withAdmin(
                createNotice({
                  title: '未发布草稿',
                  content: '不应出现在收件箱',
                  noticeType: 'announcement',
                  targetScope: 'all',
                  targetDepartmentIds: [],
                  targetRoleIds: [],
                  isPinned: false,
                  publishNow: false,
                }),
              )

              yield* flushAfterCommit

              // 验证 SSE 精准定向推送：member 仅收到 allNotice 与 rdNotice（不泄露 opsNotice / adminRoleNotice）
              assert.deepStrictEqual(
                memberEvents.map((e) => e.data.noticeId),
                [allNotice.id, rdNotice.id],
              )
              // admin 仅收到 allNotice 与 adminRoleNotice（不泄露 rdNotice / opsNotice）
              assert.deepStrictEqual(
                adminEvents.map((e) => e.data.noticeId),
                [allNotice.id, adminRoleNotice.id],
              )

              // member 收件箱可见公告：仅 rdNotice（置顶第一）与 allNotice（第二）
              const memberInboxNotices = yield* withMember(
                listMyVisibleNotices({
                  page: 1,
                  pageSize: 20,
                  sortBy: 'publishedAt',
                  sortOrder: 'desc',
                }),
              )
              assert.deepStrictEqual(
                memberInboxNotices.items.map((item) => item.id),
                [rdNotice.id, allNotice.id],
              )
              assert.isFalse(memberInboxNotices.items[0]?.isRead)
              assert.notProperty(memberInboxNotices.items[0], 'content')

              assert.deepStrictEqual(yield* withMember(getMyVisibleNotice(rdNotice.id)), {
                content: rdNotice.content,
              })
              for (const id of [opsNotice.id, adminRoleNotice.id, draftNotice.id, randomUUID()]) {
                expectAppErrorCode(
                  yield* Effect.exit(withMember(getMyVisibleNotice(id))),
                  'NOT_FOUND',
                )
              }

              const summaryBefore = yield* withMember(getUnreadSummary())
              assert.deepStrictEqual(summaryBefore, {
                personalUnreadCount: 0,
                noticeUnreadCount: 2,
                totalUnreadCount: 2,
              })

              // 越权/草稿标记已读 -> 404
              expectAppErrorCode(
                yield* Effect.exit(withMember(markMyNoticeRead(opsNotice.id))),
                'NOT_FOUND',
              )
              expectAppErrorCode(
                yield* Effect.exit(withMember(markMyNoticeRead(draftNotice.id))),
                'NOT_FOUND',
              )

              // 幂等标记已读：两次调用返回相同 readAt，且后台统计 readCount 始终为 1
              const firstRead = yield* withMember(markMyNoticeRead(rdNotice.id))
              const secondRead = yield* withMember(markMyNoticeRead(rdNotice.id))
              assert.strictEqual(secondRead.readAt, firstRead.readAt)

              const summaryAfter = yield* withMember(getUnreadSummary())
              assert.deepStrictEqual(summaryAfter, {
                personalUnreadCount: 0,
                noticeUnreadCount: 1,
                totalUnreadCount: 1,
              })

              using query = vi.spyOn(harness.pg, 'query')
              const adminDetail = yield* withAdmin(getNoticeById(rdNotice.id))
              assert.strictEqual(adminDetail.readCount, 1)
              assert.strictEqual(adminDetail.publisherName, admin.name)
              assert.lengthOf(
                query.mock.calls.filter(([sql]) => /from "(notices|notice_reads)"/i.test(sql)),
                1,
              )

              const adminList = yield* withAdmin(
                listNotices({ page: 1, pageSize: 20, sortBy: 'createdAt', sortOrder: 'desc' }),
              )
              const listedRd = adminList.items.find((item) => item.id === rdNotice.id)
              assert.strictEqual(listedRd?.readCount, 1)
              assert.notProperty(listedRd, 'content')
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  unsubAdmin?.()
                  unsubMember?.()
                }),
              ),
            )
          }),
        )
        .pipe(Effect.provide(buildTestLayer()))
    }),
  )

  it.effect('兼职部门投递和主部门同源，同一人命中两个部门仅计一次，部门停用后收回访问', () => {
    const admin = makeSuperAdmin()
    return harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const db = yield* DbService
          const hub = yield* SseHubService
          const { userMember, deptRd, deptOps } = SEED_IDS
          const delivered: SseEventMessage[] = []
          hub.subscribe(userMember, (message) => delivered.push(message))
          yield* db.use((d) =>
            d
              .insert(userDepartments)
              .values({ userId: userMember, departmentId: deptOps, isPrimary: false }),
          )
          const { noticeReach } = moduleManifest.contributes.dashboardMetrics
          const before = yield* noticeReach()
          const publish = (targetDepartmentIds: string[]) =>
            createNotice(
              CreateNoticeInputSchema.parse({
                title: '兼职公告',
                content: '正文',
                targetScope: 'departments',
                targetDepartmentIds,
                publishNow: true,
              }),
            )
          const second = yield* publish([deptOps])
          const both = yield* publish([deptRd, deptOps])
          yield* flushAfterCommit
          assert.deepEqual(
            delivered.map(({ data }) => data.noticeId),
            [second.id, both.id],
          )
          const member = (yield* loadPrincipalFromDb(userMember))!
          assert.deepEqual(
            yield* getMyVisibleNotice(second.id).pipe(Effect.provideService(CurrentActor, member)),
            { content: '正文' },
          )
          yield* markMyNoticeRead(both.id).pipe(Effect.provideService(CurrentActor, member))
          assert.deepEqual(yield* noticeReach(), {
            publishedCount: before.publishedCount + 2,
            expectedReads: before.expectedReads + 2,
            actualReads: before.actualReads + 1,
          })
          yield* db.use((d) =>
            d.update(departments).set({ status: 'disabled' }).where(eq(departments.id, deptOps)),
          )
          const current = (yield* loadPrincipalFromDb(userMember))!
          assert.strictEqual(
            (yield* Effect.flip(
              getMyVisibleNotice(second.id).pipe(Effect.provideService(CurrentActor, current)),
            )).code,
            'NOT_FOUND',
          )
          assert.isEmpty(
            yield* findNoticeTargetUserIdsRepo('departments', [deptOps], [], [userMember]),
          )
          assert.deepEqual(yield* noticeReach(), {
            publishedCount: before.publishedCount + 2,
            expectedReads: before.expectedReads + 1,
            actualReads: before.actualReads + 1,
          })
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, makeContext(admin)),
        Effect.provideService(CurrentActor, admin),
        Effect.provide(buildTestLayer()),
      )
  })

  it.effect('收件箱、SSE 和看板均排除停用及软删除账号', () => {
    const admin = makeSuperAdmin()
    const member = makeMember()
    const deletedUser = { ...member, id: randomUUID() }
    return harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const db = yield* DbService
          const hub = yield* SseHubService
          const recipients = [admin, member, deletedUser]
          const delivered = new Map<string, SseEventMessage[]>()
          for (const actor of recipients) {
            const messages: SseEventMessage[] = []
            delivered.set(actor.id, messages)
            hub.subscribe(actor.id, (message) => messages.push(message))
          }
          yield* insertTestUsers({
            id: deletedUser.id,
            name: '软删除账号',
            username: 'deleted-recipient',
            departmentId: deletedUser.departmentId,
          })
          yield* db.use((d) =>
            d.insert(userRoles).values({ userId: deletedUser.id, roleId: SEED_IDS.roleMember }),
          )
          const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
          const targets = [
            { targetScope: 'all', targetDepartmentIds: [], targetRoleIds: [] },
            {
              targetScope: 'departments',
              targetDepartmentIds: [SEED_IDS.deptHq, SEED_IDS.deptRd],
              targetRoleIds: [],
            },
            {
              targetScope: 'roles',
              targetDepartmentIds: [],
              targetRoleIds: [SEED_IDS.roleSuperAdmin, SEED_IDS.roleMember],
            },
          ] as const
          const noticeIds: string[] = []
          for (const target of targets) {
            const notice = yield* createNotice({
              title: '账号状态测试公告',
              content: '仅向启用账号投递',
              noticeType: 'announcement',
              ...target,
              targetDepartmentIds: [...target.targetDepartmentIds],
              targetRoleIds: [...target.targetRoleIds],
              isPinned: false,
              publishNow: true,
            })
            noticeIds.push(notice.id)
          }
          yield* db.use((d) =>
            d
              .insert(noticeReads)
              .values(
                noticeIds
                  .slice(0, -1)
                  .flatMap((noticeId) =>
                    recipients.map(({ id: userId }) => ({ noticeId, userId })),
                  ),
              ),
          )
          const { noticeReach, recentNotices } = moduleManifest.contributes.dashboardMetrics
          const before = yield* noticeReach()
          yield* db.use((d) =>
            d.update(users).set({ status: 'disabled' }).where(eq(users.id, member.id)),
          )
          yield* db.use((d) =>
            d
              .update(users)
              .set({ deletedAt: instantToDate(now) })
              .where(eq(users.id, deletedUser.id)),
          )
          yield* flushAfterCommit
          assert.sameMembers(
            delivered.get(admin.id)!.map(({ data }) => data.noticeId),
            noticeIds,
          )
          const unreadNoticeId = noticeIds.at(-1)!
          for (const actor of [member, deletedUser]) {
            assert.isEmpty(delivered.get(actor.id)!)
            const inbox = yield* listMyVisibleNotices({
              page: 1,
              pageSize: 20,
              sortBy: 'publishedAt',
              sortOrder: 'desc',
            }).pipe(Effect.provideService(CurrentActor, actor))
            assert.isEmpty(inbox.items)
            const { noticeUnreadCount } = yield* getUnreadSummary().pipe(
              Effect.provideService(CurrentActor, actor),
            )
            assert.equal(noticeUnreadCount, 0)
            expectAppErrorCode(
              yield* Effect.exit(
                getMyVisibleNotice(unreadNoticeId).pipe(Effect.provideService(CurrentActor, actor)),
              ),
              'NOT_FOUND',
            )
            const mark = yield* Effect.exit(
              markMyNoticeRead(unreadNoticeId).pipe(Effect.provideService(CurrentActor, actor)),
            )
            expectAppErrorCode(mark, 'NOT_FOUND')
            assert.isEmpty(
              yield* recentNotices(
                {
                  userId: actor.id,
                  departmentIds: actor.departmentIds ?? [],
                  roleIds: actor.roles.map(({ id }) => id),
                },
                10,
              ),
            )
          }
          assert.isEmpty(
            yield* db.use((d) =>
              d.select().from(noticeReads).where(eq(noticeReads.noticeId, unreadNoticeId)),
            ),
          )
          const after = yield* noticeReach()
          assert.deepEqual(after, {
            publishedCount: before.publishedCount,
            expectedReads: before.expectedReads - 6,
            actualReads: before.actualReads - 4,
          })
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, makeContext(admin)),
        Effect.provideService(CurrentActor, admin),
        Effect.provide(buildTestLayer()),
      )
  })

  it.effect('个人站内信严格按 recipientId 隔离，并验证密码重置与异步导出联动落库与 SSE', () =>
    Effect.gen(function* () {
      const admin = makeSuperAdmin()
      const member = makeMember()

      yield* harness
        .runInRollbackTx(({ flushAfterCommit }) =>
          Effect.gen(function* () {
            const inbox = yield* InboxService
            const sseHub = yield* SseHubService
            const adminEvents: SseEventMessage[] = []
            const memberEvents: SseEventMessage[] = []
            const unsubAdmin = sseHub.subscribe(admin.id, (msg) => adminEvents.push(msg))
            const unsubMember = sseHub.subscribe(member.id, (msg) => memberEvents.push(msg))

            return yield* Effect.gen(function* () {
              const withAdmin = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                eff.pipe(
                  Effect.provideService(CurrentRequestContext, makeContext(admin)),
                  Effect.provideService(CurrentActor, admin),
                )
              const withMember = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
                eff.pipe(
                  Effect.provideService(CurrentRequestContext, makeContext(member)),
                  Effect.provideService(CurrentActor, member),
                )

              // 1. 管理员重置研发成员密码 -> 自动向研发成员写入 security 站内信
              yield* withAdmin(
                resetUserPassword({
                  id: member.id,
                  newPassword: 'ResetPassword!2026',
                  mustChangePassword: true,
                }),
              )

              // 2. 给超管写入一条系统站内信，测试严格越权隔离
              const adminMsg = yield* inbox.deliver({
                recipientId: admin.id,
                category: 'system',
                title: '超管专属消息',
                content: '仅超管本人可见',
              })

              // 3. 发起并执行一次异步字典导出 -> 自动给超管（ownerId）写入 export 站内信
              const job = yield* withAdmin(
                createExportJob({ jobType: 'dicts', format: 'csv', filters: {} }),
              )
              const exportOutcome = yield* executeExportJob(
                { exportJobId: job.id, protocolVersion: 1 },
                'test-run',
              )
              assert.strictEqual(exportOutcome.outcome, 'succeeded')

              yield* flushAfterCommit

              // 校验研发成员仅看到密码重置安全消息，看不到超管消息
              const memberInbox = yield* withMember(
                listMyNotifications({
                  page: 1,
                  pageSize: 20,
                  sortBy: 'createdAt',
                  sortOrder: 'desc',
                }),
              )
              assert.strictEqual(memberInbox.pagination.total, 1)
              assert.strictEqual(memberInbox.items[0]?.category, 'security')
              assert.include(memberInbox.items[0]?.title ?? '', '密码')

              // 越权隔离：研发成员尝试已读超管的站内信 -> 404
              expectAppErrorCode(
                yield* Effect.exit(withMember(markMyNotificationRead(adminMsg.id))),
                'NOT_FOUND',
              )

              // 校验超管收到 system + export 两条站内信与 notification.created SSE 事件
              const adminInbox = yield* withAdmin(
                listMyNotifications({
                  page: 1,
                  pageSize: 20,
                  sortBy: 'createdAt',
                  sortOrder: 'desc',
                }),
              )
              assert.strictEqual(adminInbox.pagination.total, 2)
              const exportNotice = adminInbox.items.find((item) => item.category === 'export')
              assert.isDefined(exportNotice)
              assert.strictEqual(exportNotice.actionUrl, `/system/exports?tab=exports&id=${job.id}`)

              const createdEvents = adminEvents.filter((e) => e.event === 'notification.created')
              assert.strictEqual(createdEvents.length, 2)

              // 幂等单条已读 + 一键全部已读仅影响当前用户
              const read1 = yield* withAdmin(markMyNotificationRead(adminMsg.id))
              const read2 = yield* withAdmin(markMyNotificationRead(adminMsg.id))
              assert.strictEqual(read2.readAt, read1.readAt)

              const markAllResult = yield* withAdmin(markAllMyNotificationsRead())
              assert.strictEqual(markAllResult.updatedCount, 1)
              const repeated = yield* withAdmin(markAllMyNotificationsRead())
              assert.strictEqual(repeated.updatedCount, 0)

              const adminSummary = yield* withAdmin(getUnreadSummary())
              assert.strictEqual(adminSummary.personalUnreadCount, 0)

              // 研发成员的未读消息不受超管“全部已读”影响
              const memberSummary = yield* withMember(getUnreadSummary())
              assert.strictEqual(memberSummary.personalUnreadCount, 1)
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  unsubAdmin?.()
                  unsubMember?.()
                }),
              ),
            )
          }),
        )
        .pipe(Effect.provide(buildTestLayer()))
    }),
  )
})
