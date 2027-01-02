import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { vi } from 'vitest'

import {
  createNotice,
  listNotices,
  getNoticeById,
  publishNotice,
  updateNotice,
} from '#features/notices/service'
import {
  getUnreadSummary,
  markAllMyNotificationsRead,
  markMyNotificationRead,
} from '#features/notifications/service'
import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import {
  approveStep,
  asUser,
  createDefinition,
  department,
  graph,
  owner,
  reviewer,
  reviewerRole,
  useApprovalFixture,
} from '#testing/approval-adapters-fixture'
import { CreateNoticeInputSchema } from '@verluma/contract'
import {
  approvalNotifications,
  auditLogs,
  departmentLeaders,
  departments,
  outboxEvents,
  users,
  roles,
  userDepartments,
  userRoles,
} from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { counts, listNotifications, readNotification } from './notifications.ts'
import { ApprovalBusinessAdapters, ApprovalNotifications } from './ports.ts'
import { catalog, detail, getDefinition, list } from './queries.ts'
import {
  deleteDraft,
  executeResult,
  remind,
  retry,
  saveDraft,
  setActive,
  start,
  vote,
  withdraw,
} from './service.ts'
import { createTasks } from './tasks.ts'

describe('审批示例与站内信集成', () => {
  const fixture = useApprovalFixture()

  it.effect('删除未发布草稿时校验设计权限和修订号，并保留审计', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const draft = yield* asUser(
            owner,
            saveDraft({
              key: `delete.${randomUUID()}`,
              name: '待删除草稿',
              businessType: 'notice.publish',
              expectedRevision: 0,
              graph: graph(),
            }),
          )
          const deletion = { id: draft.id, expectedRevision: draft.revision }
          const forbidden = yield* Effect.flip(asUser(reviewer, deleteDraft(deletion)))
          assert.strictEqual(forbidden.code, 'FORBIDDEN')
          const updated = yield* asUser(
            owner,
            saveDraft({
              ...deletion,
              key: draft.key,
              businessType: draft.businessType,
              name: '已修改草稿',
              graph: draft.graph,
            }),
          )
          const stale = yield* Effect.flip(asUser(owner, deleteDraft(deletion)))
          assert.strictEqual(stale.code, 'CONFLICT')
          assert.strictEqual((yield* getDefinition({ id: draft.id })).revision, updated.revision)

          const published = yield* createDefinition('notice.publish', false, false)
          const publishedError = yield* Effect.flip(
            asUser(owner, deleteDraft({ id: published, expectedRevision: 2 })),
          )
          assert.strictEqual(publishedError.code, 'CONFLICT')
          assert.strictEqual((yield* getDefinition({ id: published })).publishedVersion, 1)

          assert.deepEqual(
            yield* asUser(owner, deleteDraft({ id: draft.id, expectedRevision: updated.revision })),
            { id: draft.id, deleted: true },
          )
          const missing = yield* Effect.flip(asUser(owner, deleteDraft(deletion)))
          assert.strictEqual(missing.code, 'NOT_FOUND')
          const audit = yield* db.use((d) =>
            d
              .select()
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.resourceId, draft.id),
                  eq(auditLogs.action, 'approval:delete-draft'),
                ),
              ),
          )
          assert.lengthOf(audit, 1)
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('业务自动出现在目录，流程发布后须明确启用，切换和停用只影响新申请', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { adapters } = yield* catalog()
          assert.deepInclude(adapters, { businessType: 'notice.publish', fields: [] })
          if (!moduleRegistry.installedModuleIds.includes('exports')) {
            assert.isFalse(adapters.some((item) => item.businessType === 'export.users.full'))
          }

          const first = yield* createDefinition('notice.publish', false, false)
          const second = yield* createDefinition('notice.publish', false, false)
          const input = CreateNoticeInputSchema.parse({ title: '公告复核', content: '草稿正文' })
          const draft = yield* asUser(owner, createNotice(input))

          const notices = listNotices({
            page: 1,
            pageSize: 10,
            sortBy: 'createdAt',
            sortOrder: 'desc',
          })
          assert.isFalse((yield* asUser(owner, notices)).approvalRequired)
          const inactiveStart = yield* Effect.flip(
            asUser(owner, start({ businessType: 'notice.publish', businessId: draft.id })),
          )
          assert.strictEqual(inactiveStart.code, 'CONFLICT')
          const published = yield* asUser(owner, createNotice({ ...input, publishNow: true }))
          assert.strictEqual(published.status, 'published')

          const firstActive = yield* asUser(
            owner,
            setActive({ id: first, expectedRevision: 2, active: true }),
          )
          assert.isTrue(firstActive.isActive)
          assert.isTrue((yield* asUser(owner, notices)).approvalRequired)
          using query = vi.spyOn(fixture.harness.pg, 'query')
          const instance = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          const calls = query.mock.calls
          const typeLock = calls.findIndex(([sql]) => sql.includes('pg_advisory_xact_lock_shared'))
          const binding = calls.findLastIndex(([sql]) =>
            sql.includes('from "approval_active_definitions"'),
          )
          const definition = calls.findIndex(([sql]) =>
            /from "approval_definitions".*for share/i.test(sql),
          )
          assert.isAtLeast(definition, 0)
          assert.isBelow(definition, typeLock)
          assert.deepEqual(calls[typeLock]![1], [
            JSON.stringify(['approval-business-type', 'notice.publish']),
          ])
          assert.isBelow(typeLock, binding)
          const instanceLock = calls.findIndex(([sql]) => sql.includes('pg_advisory_xact_lock('))
          assert.isBelow(binding, instanceLock)
          assert.isBelow(
            instanceLock,
            calls.findIndex(([sql]) => /from "notices".*for update/i.test(sql)),
          )

          const other = yield* asUser(owner, createNotice(input))
          const withdrawn = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: other.id }),
          )
          yield* asUser(owner, withdraw(withdrawn))

          const secondActive = yield* asUser(
            owner,
            setActive({ id: second, expectedRevision: 2, active: true }),
          )
          assert.isFalse((yield* getDefinition({ id: first })).isActive)
          const duplicate = yield* Effect.flip(
            asUser(owner, start({ businessType: 'notice.publish', businessId: draft.id })),
          )
          assert.strictEqual(duplicate.code, 'CONFLICT')

          const previous = yield* asUser(owner, detail(withdrawn))
          assert.isTrue(previous.canResubmit)
          const resumed = yield* asUser(
            owner,
            start({
              businessType: 'notice.publish',
              businessId: other.id,
              resubmissionOf: previous.id,
            }),
          )
          assert.strictEqual((yield* asUser(owner, detail(resumed))).resubmissionOf, previous.id)

          yield* asUser(
            owner,
            setActive({ id: second, expectedRevision: secondActive.revision, active: false }),
          )
          assert.isFalse((yield* asUser(owner, notices)).approvalRequired)
          yield* approveStep(instance.id, 'first')
          yield* executeResult(instance.id, true, 0)
          const result = yield* asUser(owner, getNoticeById(draft.id))
          assert.strictEqual(result.status, 'published')
          const next = yield* asUser(owner, createNotice({ ...input, publishNow: true }))
          assert.strictEqual(next.status, 'published')
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('审批只指派主部门的全部有效负责人，兼职负责人不获得待办', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const other = randomUUID()
          const second = randomUUID()
          const outside = randomUUID()
          const disabled = randomUUID()
          yield* db.use((d) =>
            d.insert(users).values([
              { id: second, name: '主部门复核', username: 'primary-reviewer' },
              { id: outside, name: '兼职部门复核', username: 'secondary-reviewer' },
              {
                id: disabled,
                name: '已停用复核',
                username: 'disabled-reviewer',
                status: 'disabled',
              },
            ]),
          )
          yield* db.use((d) =>
            d
              .insert(userRoles)
              .values(
                [second, outside, disabled].map((userId) => ({ userId, roleId: reviewerRole })),
              ),
          )
          yield* db.use((d) =>
            d.insert(departments).values({ id: other, code: 'other', name: '兼职部门' }),
          )
          yield* db.use((d) =>
            d
              .insert(userDepartments)
              .values({ userId: owner, departmentId: other, isPrimary: false }),
          )
          yield* db.use((d) =>
            d.insert(departmentLeaders).values([
              { departmentId: department, userId: second },
              { departmentId: department, userId: disabled },
              { departmentId: other, userId: outside },
            ]),
          )
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(CreateNoticeInputSchema.parse({ title: '多人复核', content: '测试' })),
          )
          const { id } = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          for (const userId of [reviewer, second]) {
            assert.strictEqual((yield* asUser(userId, counts())).pending, 1)
            assert.isTrue((yield* asUser(userId, detail({ id }))).canVote)
          }
          assert.strictEqual((yield* asUser(outside, counts())).pending, 0)
          assert.strictEqual(
            (yield* Effect.flip(asUser(outside, detail({ id })))).code,
            'NOT_FOUND',
          )
          yield* db.use((d) =>
            d.delete(departmentLeaders).where(eq(departmentLeaders.userId, second)),
          )
          assert.strictEqual((yield* asUser(second, counts())).pending, 0)
          assert.strictEqual((yield* asUser(reviewer, counts())).pending, 1)
          yield* approveStep(id, 'first')
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('公告单级复核，撤销部门负责人立即收回待办，审批站内信独立已读并在提交后推送', () =>
    fixture.harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const db = yield* DbService
          const hub = yield* SseHubService
          const pushed: SseEventMessage[] = []
          const unsubscribe = hub.subscribe(reviewer, (message) => pushed.push(message))
          yield* createDefinition('notice.publish')
          assert.deepInclude(yield* catalog(), { organizationLeader: true })
          const input = CreateNoticeInputSchema.parse({ title: '公告复核', content: '草稿正文' })
          const noDirectCreate = yield* Effect.flip(
            asUser(owner, createNotice({ ...input, publishNow: true })),
          )
          assert.strictEqual(noDirectCreate.code, 'UNPROCESSABLE_ENTITY')
          const draft = yield* asUser(owner, createNotice(input))
          const noDirectPublish = yield* Effect.flip(
            asUser(
              owner,
              publishNotice(draft.id, (yield* asUser(owner, getNoticeById(draft.id))).version),
            ),
          )
          assert.strictEqual(noDirectPublish.code, 'UNPROCESSABLE_ENTITY')
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['approval:read'] })
              .where(eq(roles.id, reviewerRole)),
          )
          const unavailable = yield* Effect.flip(
            asUser(owner, start({ businessType: 'notice.publish', businessId: draft.id })),
          )
          assert.strictEqual(unavailable.code, 'UNPROCESSABLE_ENTITY')
          assert.isEmpty((yield* asUser(reviewer, listNotifications({ limit: 5 }))).items)
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['approval:read', 'approval:vote'] })
              .where(eq(roles.id, reviewerRole)),
          )
          const { id } = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id.toUpperCase() }),
          )
          assert.strictEqual((yield* asUser(owner, detail({ id }))).businessId, draft.id)
          const duplicate = yield* Effect.flip(
            asUser(owner, start({ businessType: 'notice.publish', businessId: draft.id })),
          )
          assert.strictEqual(duplicate.code, 'CONFLICT')
          const page = yield* asUser(reviewer, listNotifications({ limit: 5 }))
          assert.deepEqual(
            page.items.map((item) => item.instanceId),
            [id],
          )
          assert.deepEqual(yield* asUser(reviewer, counts()), { unread: 1, pending: 1 })
          assert.strictEqual(
            (yield* asUser(reviewer, list({ view: 'pending', page: 1, pageSize: 5 }))).items[0]?.id,
            id,
          )
          assert.isEmpty(pushed)
          yield* flushAfterCommit
          assert.deepEqual(pushed, [{ event: 'approval.changed', data: { instanceId: id } }])
          const message = page.items[0]!
          assert.strictEqual(message.kind, 'assigned')
          assert.strictEqual(
            (yield* Effect.flip(asUser(reviewer, markMyNotificationRead(message.id)))).code,
            'NOT_FOUND',
          )
          assert.strictEqual(
            (yield* asUser(reviewer, markAllMyNotificationsRead())).updatedCount,
            0,
          )
          assert.strictEqual((yield* asUser(reviewer, getUnreadSummary())).personalUnreadCount, 0)
          assert.strictEqual(
            (yield* Effect.flip(asUser(owner, readNotification({ id: message.id })))).code,
            'NOT_FOUND',
          )
          yield* asUser(reviewer, readNotification({ id: message.id }))
          assert.deepEqual(yield* asUser(reviewer, counts()), { unread: 0, pending: 1 })

          yield* db.use((d) =>
            d
              .update(departmentLeaders)
              .set({ userId: owner })
              .where(eq(departmentLeaders.departmentId, department)),
          )
          assert.strictEqual((yield* asUser(reviewer, counts())).pending, 0)
          const listInput = { page: 1, pageSize: 5 }
          const reviewerPage = yield* asUser(reviewer, list(listInput))
          assert.isEmpty(reviewerPage.items)
          assert.strictEqual(reviewerPage.pagination.total, 0)
          const ownerPage = yield* asUser(owner, list({ ...listInput, status: 'pending' }))
          assert.deepEqual(
            ownerPage.items.map((item) => item.id),
            [id],
          )
          const outOfRange = yield* asUser(owner, list({ ...listInput, page: 2 }))
          assert.isEmpty(outOfRange.items)
          assert.strictEqual(outOfRange.pagination.total, 1)
          const approvedPage = yield* asUser(owner, list({ ...listInput, status: 'approved' }))
          assert.strictEqual(approvedPage.pagination.total, 0)
          assert.strictEqual(
            (yield* Effect.flip(asUser(reviewer, detail({ id })))).code,
            'NOT_FOUND',
          )
          const nodeId = (yield* asUser(owner, detail({ id }))).currentNodeId!
          yield* asUser(owner, remind({ id, nodeId }))
          assert.deepEqual(yield* asUser(reviewer, counts()), { unread: 0, pending: 0 })
          assert.strictEqual(
            (yield* Effect.flip(asUser(reviewer, vote({ id, nodeId, decision: 'approve' })))).code,
            'FORBIDDEN',
          )
          yield* db.use((d) =>
            d
              .update(departmentLeaders)
              .set({ userId: reviewer })
              .where(eq(departmentLeaders.departmentId, department)),
          )
          yield* approveStep(id, 'first')
          // 已办结的节点不能重复投票或被申请人撤回，业务执行仍由原来的任务推进。
          for (const decision of ['approve', 'reject'] as const) {
            const error = yield* Effect.flip(
              asUser(reviewer, vote({ id, nodeId, decision, reason: '迟到的表决' })),
            )
            assert.strictEqual(error.code, 'CONFLICT')
          }
          assert.strictEqual((yield* Effect.flip(asUser(owner, withdraw({ id })))).code, 'CONFLICT')
          const decisions = yield* db.use((d) =>
            d
              .select({ action: auditLogs.action })
              .from(auditLogs)
              .where(eq(auditLogs.resourceId, id)),
          )
          assert.deepEqual(
            decisions.filter(
              ({ action }) => action === 'approval:vote' || action === 'approval:withdraw',
            ),
            [{ action: 'approval:vote' }],
          )
          yield* executeResult(id, true, 0)
          const published = yield* asUser(owner, getNoticeById(draft.id))
          assert.strictEqual(published.status, 'published')
          const processed = yield* asUser(owner, detail({ id }))
          assert.strictEqual(processed.executionStatus, 'succeeded')
          const handled = yield* asUser(reviewer, list({ ...listInput, status: 'approved' }))
          assert.deepEqual(
            handled.items.map((item) => item.id),
            [id],
          )
          // 已投票且仍具指派资格，默认视图只返回一条，待办数已清零。
          assert.strictEqual(handled.pagination.total, 1)
          assert.deepEqual(
            (yield* asUser(reviewer, list({ ...listInput, view: 'handled' }))).items,
            handled.items,
          )
          assert.strictEqual((yield* asUser(reviewer, counts())).pending, 0)
          const adapters = yield* ApprovalBusinessAdapters
          yield* adapters['notice.publish']!.execute({
            instanceId: id,
            businessId: draft.id,
            businessVersion: processed.businessVersion,
            applicantId: owner,
            result: 'approved',
          })
          const records = yield* db.use((d) =>
            d
              .select()
              .from(auditLogs)
              .where(
                and(eq(auditLogs.resourceId, draft.id), eq(auditLogs.action, 'notice:publish')),
              ),
          )
          assert.lengthOf(records, 1)
          assert.strictEqual(records[0]?.afterSnapshot?.['approvalInstanceId'], id)
          unsubscribe?.()
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('同一审批事件按批投递，重放只给新增收件人写信和推送', () =>
    fixture.harness
      .runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(CreateNoticeInputSchema.parse({ title: '批量通知', content: '测试' })),
          )
          const instance = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          const detailRow = yield* asUser(owner, detail(instance))
          const assigned = detailRow.events.find((event) => event.kind === 'assigned')!
          const people = Array.from({ length: 1001 }, () => randomUUID())
          yield* db.use((d) =>
            d
              .insert(users)
              .values(people.map((id) => ({ id, name: '审批通知接收人', username: id }))),
          )
          const notifications = yield* ApprovalNotifications
          const hub = yield* SseHubService
          const pushed: string[] = []
          for (const id of [reviewer, people[0]!]) {
            const unsubscribe = hub.subscribe(id, () => pushed.push(id))
            assert.isOk(unsubscribe)
            yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
          }
          const input = {
            eventId: assigned.id,
            kind: assigned.kind,
            instanceId: instance.id,
            nodeId: assigned.nodeId,
            recipients: [reviewer, ...people],
            summary: draft.title,
          }
          const query = vi.spyOn(fixture.harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          yield* notifications.record(input)
          const writes = () =>
            query.mock.calls.filter(([sql]) =>
              /^insert into "(?:approval_notifications|user_notifications)"/i.test(sql),
            ).length
          assert.strictEqual(writes(), 4)
          query.mockClear()
          yield* notifications.record(input)
          assert.strictEqual(writes(), 0)
          assert.strictEqual(
            yield* db.use((d) =>
              d.$count(approvalNotifications, eq(approvalNotifications.eventId, assigned.id)),
            ),
            people.length + 1,
          )
          assert.isEmpty(pushed)
          yield* flushAfterCommit
          assert.sameMembers(pushed, [reviewer, people[0]!])
        }),
      )
      .pipe(Effect.scoped, Effect.provide(fixture.testLayer())),
  )

  it.effect('同一时刻的审批通知按 ID 续页，首条已读不影响后续未读页', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(CreateNoticeInputSchema.parse({ title: '催办分页', content: '正文' })),
          )
          const { id } = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          const { currentNodeId } = yield* asUser(owner, detail({ id }))
          yield* asUser(owner, remind({ id, nodeId: currentNodeId! }))
          const input = { limit: 1, unreadOnly: true }
          using query = vi.spyOn(fixture.harness.pg, 'query')
          const first = yield* asUser(reviewer, listNotifications(input))
          assert.isOk(first.nextCursor)
          yield* asUser(reviewer, readNotification({ id: first.items[0]!.id }))
          const last = yield* asUser(
            reviewer,
            listNotifications({ ...input, cursor: first.nextCursor }),
          )
          assert.isNull(last.nextCursor)
          assert.sameMembers(
            [...first.items, ...last.items].map(({ kind }) => kind),
            ['assigned', 'reminded'],
          )
          assert.strictEqual(first.items[0]!.createdAt, last.items[0]!.createdAt)
          assert.isTrue(first.items[0]!.id > last.items[0]!.id)
          assert.lengthOf(
            query.mock.calls.filter(([sql]) => sql.includes('from "user_notifications"')),
            2,
          )
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('重试须能查看该单，撤销读权限的申请人和未参与的超管均不能重新入队', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(CreateNoticeInputSchema.parse({ title: '审批权限', content: '正文' })),
          )
          const instance = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          yield* approveStep(instance.id, 'first')
          yield* asUser(owner, updateNotice({ id: draft.id, title: '改稿导致执行失败' }))
          yield* executeResult(instance.id, true, 0)
          const queued = db.use((d) =>
            d.$count(outboxEvents, eq(outboxEvents.subjectId, instance.id)),
          )
          const before = yield* queued
          const outsider = randomUUID()
          yield* db.use((d) =>
            d
              .insert(users)
              .values({ id: outsider, username: outsider, name: '未参与', isSuperAdmin: true }),
          )
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['approval:retry'] })
              .where(eq(roles.id, reviewerRole)),
          )
          yield* db.use((d) => d.insert(userRoles).values({ userId: owner, roleId: reviewerRole }))
          yield* db.use((d) =>
            d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)),
          )
          for (const [id, code] of [
            [owner, 'FORBIDDEN'],
            [outsider, 'NOT_FOUND'],
          ] as const) {
            assert.equal((yield* Effect.flip(asUser(id, detail(instance)))).code, code)
            assert.equal((yield* Effect.flip(asUser(id, retry(instance)))).code, code)
            assert.equal(yield* queued, before)
          }
          yield* db.use((d) =>
            d.update(users).set({ isSuperAdmin: true }).where(eq(users.id, reviewer)),
          )
          assert.isTrue((yield* asUser(reviewer, detail(instance))).canRetry)
          yield* asUser(reviewer, retry(instance))
          assert.equal(yield* queued, before + 1)
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('人工重试后，上一轮执行任务的末次补投不能耗尽本轮重试机会', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(CreateNoticeInputSchema.parse({ title: '队列恢复', content: '正文' })),
          )
          const instance = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          yield* approveStep(instance.id, 'first')

          const [wait, , task] = createTasks()
          const queued = db.use((d) =>
            d
              .select({ id: outboxEvents.id, input: outboxEvents.input })
              .from(outboxEvents)
              .where(
                and(eq(outboxEvents.subjectId, instance.id), eq(outboxEvents.taskName, task.name)),
              ),
          )
          const run = (row: { id: string; input: Record<string, unknown> }, attempt: number) =>
            task.execute(
              { ...row.input, outboxEventId: row.id },
              {
                taskName: task.name,
                runId: row.id,
                traceId: instance.id,
                attempt,
                signal: new AbortController().signal,
              },
            )
          const adapters = yield* ApprovalBusinessAdapters
          const outage = Effect.provideService(ApprovalBusinessAdapters, {
            'notice.publish': {
              ...adapters['notice.publish']!,
              execute: () =>
                appError('INTERNAL_SERVER_ERROR', undefined, { why: '模拟业务临时故障' }),
            },
          })
          const [original] = yield* queued
          const lastAttempt = run(original!, task.retries + 1).pipe(outage)
          yield* lastAttempt
          assert.strictEqual((yield* asUser(owner, detail(instance))).executionStatus, 'failed')
          yield* asUser(owner, retry(instance))
          const current = (yield* queued).find((row) => row.id !== original!.id)
          assert.isOk(current)
          const unbound = { instanceId: instance.id }
          const invalid = yield* Effect.flip(
            run({ id: original!.id, input: unbound }, task.retries + 1),
          )
          assert.deepInclude(invalid, { code: 'VALIDATION_ERROR' })
          assert.isFalse(wait.inputSchema.safeParse(unbound).success)
          assert.strictEqual((yield* asUser(owner, detail(instance))).executionStatus, 'pending')
          yield* lastAttempt
          const waiting = yield* asUser(owner, detail(instance))
          assert.strictEqual(waiting.executionStatus, 'pending')
          assert.lengthOf(
            waiting.events.filter((event) => event.kind === 'executionFailed'),
            1,
          )
          yield* run(current, 1)
          yield* run(current, 1)
          const done = yield* asUser(owner, detail(instance))
          assert.strictEqual(done.executionStatus, 'succeeded')
          assert.lengthOf(
            done.events.filter((event) => event.kind === 'executionSucceeded'),
            1,
          )
          assert.strictEqual((yield* asUser(owner, getNoticeById(draft.id))).status, 'published')
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )

  it.effect('公告复核期间改稿后旧审批不能发布，重新送审才发布新稿', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* createDefinition('notice.publish')
          const draft = yield* asUser(
            owner,
            createNotice(
              CreateNoticeInputSchema.parse({ title: '版本校验', content: '原公告正文' }),
            ),
          )
          const instance = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          yield* asUser(owner, updateNotice({ id: draft.id, content: '编辑后的公告正文' }))
          yield* approveStep(instance.id, 'first')
          yield* executeResult(instance.id, true, 0)
          assert.strictEqual((yield* asUser(owner, detail(instance))).executionStatus, 'failed')
          assert.strictEqual((yield* asUser(owner, getNoticeById(draft.id))).status, 'draft')
          const fresh = yield* asUser(
            owner,
            start({ businessType: 'notice.publish', businessId: draft.id }),
          )
          assert.notStrictEqual(fresh.id, instance.id)
          yield* approveStep(fresh.id, 'first')
          yield* executeResult(fresh.id, true, 0)
          assert.strictEqual((yield* asUser(owner, detail(fresh))).executionStatus, 'succeeded')
          const published = yield* asUser(owner, getNoticeById(draft.id))
          assert.strictEqual(published.status, 'published')
          assert.strictEqual(published.content, '编辑后的公告正文')
        }),
      )
      .pipe(Effect.provide(fixture.testLayer())),
  )
})
