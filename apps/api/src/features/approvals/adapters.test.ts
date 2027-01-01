import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { beforeAll, vi } from 'vitest'

import {
  cancelExportJob,
  createExportJob,
  createUsersListExportJob,
  executeExportJob,
} from '#features/exports/service'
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
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService, parseEnv } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { InboxService } from '#infra/inbox.layer'
import { SessionStoreService } from '#infra/session-store'
import { CsvService } from '#infra/table-capabilities'
import { WebhookService } from '#infra/webhook.layer'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { hatchetLayerStub, redisLayerStub, storageLayerStub } from '#testing/stubs/index'
import { CreateNoticeInputSchema, type ApprovalGraph } from '@verluma/contract'
import {
  approvalNotifications,
  approvalNodes,
  auditLogs,
  departmentLeaders,
  departments,
  exportJobs,
  exportRecords,
  outboxEvents,
  users,
  roles,
  userDepartments,
  userRoles,
} from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { moduleManifest } from './module.ts'
import { counts, listNotifications, readNotification } from './notifications.ts'
import { ApprovalBusinessAdapters, ApprovalNotifications } from './ports.ts'
import { catalog, detail, getDefinition, list } from './queries.ts'
import {
  deleteDraft,
  executeResult,
  inspectWaitingNode,
  publish,
  remind,
  retry,
  saveDraft,
  setActive,
  start,
  vote,
  withdraw,
} from './service.ts'
import { createTasks } from './tasks.ts'

const env = parseEnv({
  NODE_ENV: 'test',
  APP_PUBLIC_URL: 'http://localhost:3000',
  ADMIN_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'test-database',
  REDIS_URL: 'test-redis',
  BETTER_AUTH_SECRET: 'test-only-secret-for-approvals-123456',
  BETTER_AUTH_URL: 'http://localhost:3000',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'test',
  S3_SECRET_ACCESS_KEY: 'test',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
})

const owner = randomUUID()
const reviewer = randomUUID()
const department = randomUUID()
const reviewerRole = randomUUID()

const asUser = <A, E, R>(userId: string, operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const actor = yield* loadPrincipalFromDb(userId)
    assert.isNotNull(actor)
    return yield* operation.pipe(
      Effect.provideService(CurrentActor, actor!),
      Effect.provideService(CurrentRequestContext, {
        user: actor,
        traceId: 'approval-business-test',
        authMode: 'cookie',
        sessionId: null,
        ipAddress: null,
        userAgent: null,
      }),
    )
  })

function graph(conditional = false): ApprovalGraph {
  const position = { x: 0, y: 0 }
  const first = {
    id: 'first',
    title: '初审',
    position,
    config: { kind: 'approval', role: '', assignment: { kind: 'organizationLeader' }, quorum: 1 },
  } as const
  const steps: ApprovalGraph['steps'] = [
    { id: 'start', title: '', position, config: { kind: 'start' } },
    first,
    { id: 'yes', title: '', position, config: { kind: 'end', result: 'approved' } },
    { id: 'no', title: '', position, config: { kind: 'end', result: 'rejected' } },
  ]
  const transitions: ApprovalGraph['transitions'] = [
    { source: 'start', target: 'first', outcome: 'next' },
    { source: 'first', target: conditional ? 'size' : 'yes', outcome: 'approve' },
    { source: 'first', target: 'no', outcome: 'reject' },
  ]
  if (conditional) {
    steps.push(
      {
        id: 'size',
        title: '',
        position,
        config: { kind: 'condition', field: 'rowCount', threshold: 2 },
      },
      {
        ...first,
        id: 'second',
        title: '复核',
        config: { ...first.config, role: reviewerRole.toUpperCase(), assignment: { kind: 'role' } },
      },
    )
    transitions.push(
      { source: 'size', target: 'second', outcome: 'atLeast' },
      { source: 'size', target: 'yes', outcome: 'below' },
      { source: 'second', target: 'yes', outcome: 'approve' },
      { source: 'second', target: 'no', outcome: 'reject' },
    )
  }
  return { version: 3, steps, transitions }
}

const createDefinition = Effect.fnUntraced(function* (
  businessType: string,
  conditional = false,
  active = true,
) {
  const draft = yield* asUser(
    owner,
    saveDraft({
      key: `test.${randomUUID()}`,
      name: '测试流程',
      businessType,
      expectedRevision: 0,
      graph: graph(conditional),
    }),
  )
  yield* asUser(owner, publish({ id: draft.id, expectedRevision: draft.revision }))
  if (active) {
    yield* asUser(owner, setActive({ id: draft.id, expectedRevision: draft.revision + 1, active }))
  }
  return draft.id
})

const approveStep = Effect.fnUntraced(function* (id: string, stepId: string) {
  const before = yield* asUser(reviewer, detail({ id }))
  const node = before.nodes.find((entry) => entry.id === before.currentNodeId)
  assert.strictEqual(node?.stepId, stepId)
  assert.isTrue(before.canVote)
  yield* asUser(reviewer, vote({ id, nodeId: node!.id, decision: 'approve' }))
  yield* inspectWaitingNode(id, node!.id)
})

describe('审批示例与站内信集成', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness({ rollbackIsolationLevel: 'repeatable read' })
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.use((d) =>
          d.insert(users).values([
            { id: owner, name: '审批申请人', username: 'approval-owner', isSuperAdmin: true },
            { id: reviewer, name: '审批复核人', username: 'approval-reviewer' },
          ]),
        )
        yield* db.use((d) =>
          d.insert(departments).values({
            id: department,
            code: 'approval-review',
            name: '审批部门',
          }),
        )
        yield* db.use((d) =>
          d.insert(departmentLeaders).values({ userId: reviewer, departmentId: department }),
        )
        yield* db.use((d) =>
          d.insert(userDepartments).values({ userId: owner, departmentId: department }),
        )
        yield* db.use((d) =>
          d.insert(roles).values({
            id: reviewerRole,
            name: '审批复核',
            code: 'approval-review',
            permissions: ['approval:read', 'approval:vote'],
          }),
        )
        yield* db.use((d) => d.insert(userRoles).values({ userId: reviewer, roleId: reviewerRole }))
      }).pipe(Effect.provide(harness.dbLayer)),
    )
    return () => harness.close()
  })

  function testLayer() {
    const sse = SseHubService.layer({ subscribeBroadcast: false })
    const redis = redisLayerStub()
    const hatchet = hatchetLayerStub()
    const core = Layer.mergeAll(
      harness.dbLayer,
      sse,
      AuthzService.layer,
      storageLayerStub(),
      CsvService.layer,
      hatchet,
      redis,
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      SessionStoreService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      WebhookService.layer({ adapters: [] }).pipe(Layer.provide([harness.dbLayer, hatchet])),
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(EnvService, env),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      InboxService.layerLive.pipe(Layer.provide([harness.dbLayer, sse])),
    )
    return moduleManifest.contributes.layers[0]!().pipe(Layer.provideMerge(core))
  }

  it.effect('删除未发布草稿时校验设计权限和修订号，并保留审计', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('业务自动出现在目录，流程发布后须明确启用，切换和停用只影响新申请', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { adapters } = yield* catalog()
          assert.deepInclude(adapters, { businessType: 'notice.publish', fields: [] })
          assert.deepInclude(adapters, { businessType: 'export.users.full', fields: ['rowCount'] })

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
          using query = vi.spyOn(harness.pg, 'query')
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('审批只指派主部门的全部有效负责人，兼职负责人不获得待办', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('公告单级复核，撤销部门负责人立即收回待办，审批站内信独立已读并在提交后推送', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('缺少读取、发起或查看审批能力时拒绝受理，自助导出按实际范围核定', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('export.users.full', true)
          const permissions = [
            'user:read',
            'export:create',
            'export:read',
            'approval:read',
            'approval:start',
          ] as const
          const input = { jobType: 'users', format: 'csv' } as const
          for (const missing of ['export:read', 'approval:start', 'approval:read']) {
            yield* db.use((d) =>
              d
                .update(roles)
                .set({
                  permissions: permissions.filter((item) => item !== missing),
                  dataScope: 'ALL',
                })
                .where(eq(roles.id, reviewerRole)),
            )
            const denied = yield* Effect.flip(asUser(reviewer, createExportJob(input)))
            assert.strictEqual(denied.code, 'FORBIDDEN')
          }
          const pending = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.ownerId, reviewer)),
          )
          assert.isEmpty(pending)
          const allowed = yield* asUser(
            reviewer,
            createExportJob({ ...input, filters: { status: 'active' } }),
          )
          assert.strictEqual(allowed.status, 'pending')
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('送审后必须先撤回再取消，取消后原节点不能表决也不能重提', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('export.users.full', true)
          const full = yield* asUser(owner, createExportJob({ jobType: 'users', format: 'csv' }))
          yield* executeExportJob({ exportJobId: full.id, protocolVersion: 1 }, 'prepare')
          const input = { businessType: 'export.users.full', businessId: full.id }
          const started = yield* asUser(owner, start(input))
          const nodeId = (yield* asUser(reviewer, detail(started))).currentNodeId!
          const denied = yield* Effect.flip(asUser(owner, cancelExportJob(full.id)))
          assert.strictEqual(denied.code, 'STATE_TRANSITION_CONFLICT')
          const [job] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, full.id)),
          )
          assert.strictEqual(job?.stage, 'approval')
          yield* asUser(owner, withdraw(started))
          assert.isTrue((yield* asUser(owner, detail(started))).canResubmit)
          assert.strictEqual((yield* asUser(owner, cancelExportJob(full.id))).stage, 'cancelled')
          assert.isFalse((yield* asUser(owner, detail(started))).canResubmit)
          const late = yield* Effect.flip(
            asUser(reviewer, vote({ ...started, nodeId, decision: 'approve' })),
          )
          assert.strictEqual(late.code, 'CONFLICT')
          const replay = yield* Effect.flip(
            asUser(owner, start({ ...input, resubmissionOf: started.id })),
          )
          assert.strictEqual(replay.code, 'STATE_TRANSITION_CONFLICT')
          yield* executeResult(started.id, true, 0)
          assert.strictEqual((yield* asUser(owner, detail(started))).status, 'withdrawn')
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('临近快照过期送审，初审和复核共用截止上限，到期后不能投票', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* createDefinition('export.users.full', true)
          const full = yield* asUser(owner, createExportJob({ jobType: 'users', format: 'csv' }))
          yield* executeExportJob({ exportJobId: full.id, protocolVersion: 1 }, 'prepare')
          const db = yield* DbService
          const [job] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, full.id)),
          )
          yield* TestClock.adjust('1438 minutes')
          const started = yield* asUser(
            owner,
            start({ businessType: 'export.users.full', businessId: full.id }),
          )
          yield* TestClock.adjust('1 minute')
          yield* approveStep(started.id, 'first')
          const current = yield* asUser(reviewer, detail(started))
          assert.lengthOf(current.nodes, 2)
          for (const node of current.nodes) {
            assert.strictEqual(node.deadlineAt, job!.snapshotExpiresAt!.toString())
          }
          const nodeId = current.currentNodeId!
          // 模拟升级前已经排队、记录的审批截止时间晚于快照失效时间的旧节点。
          yield* db.use((d) =>
            d
              .update(approvalNodes)
              .set({
                deadlineAt: job!.snapshotExpiresAt!.add({ hours: 1 }),
              })
              .where(eq(approvalNodes.id, nodeId)),
          )
          yield* TestClock.adjust('1 minute')
          assert.isFalse((yield* asUser(reviewer, detail(started))).canVote)
          assert.isFalse((yield* asUser(owner, detail(started))).canRemind)
          assert.strictEqual(
            (yield* Effect.flip(asUser(owner, remind({ ...started, nodeId })))).code,
            'CONFLICT',
          )
          const late = yield* Effect.flip(
            asUser(reviewer, vote({ ...started, nodeId, decision: 'approve' })),
          )
          assert.strictEqual(late.code, 'CONFLICT')
          yield* inspectWaitingNode(started.id, nodeId)
          yield* executeResult(started.id, true, 0)
          assert.strictEqual((yield* asUser(owner, detail(started))).status, 'expired')
          const [ended] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, full.id)),
          )
          assert.strictEqual(ended?.errorCode, 'APPROVAL_EXPIRED')
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('全量用户导出只发布审批时的快照，空白搜索不能绕过审批，重复执行不创建新任务', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('export.users.full', true)
          const full = yield* asUser(owner, createExportJob({ jobType: 'users', format: 'csv' }))
          const unprepared = yield* Effect.flip(
            asUser(owner, start({ businessType: 'export.users.full', businessId: full.id })),
          )
          assert.strictEqual(unprepared.code, 'STATE_TRANSITION_CONFLICT')
          for (const filters of [{}, { keyword: '' }, { keyword: '   ' }]) {
            const all = yield* asUser(
              owner,
              createUsersListExportJob({ format: 'csv', columns: ['name'], filters }),
            )
            const prepared = yield* executeExportJob(
              { exportJobId: all.id, protocolVersion: 1 },
              'prepare',
            )
            assert.strictEqual(prepared.outcome, 'approval')
            assert.isNull(prepared.resourceId)
          }
          const filtered = yield* asUser(
            owner,
            createUsersListExportJob({
              format: 'csv',
              columns: ['name'],
              filters: { keyword: 'approval-owner' },
            }),
          )
          assert.strictEqual(filtered.status, 'pending')
          const prepared = yield* executeExportJob(
            { exportJobId: full.id, protocolVersion: 1 },
            'prepare',
          )
          assert.strictEqual(prepared.outcome, 'approval')
          const withdrawn = yield* asUser(
            owner,
            start({ businessType: 'export.users.full', businessId: full.id }),
          )
          yield* asUser(owner, withdraw(withdrawn))
          const approved = yield* asUser(
            owner,
            start({
              businessType: 'export.users.full',
              businessId: full.id,
              resubmissionOf: withdrawn.id,
            }),
          )
          yield* executeResult(withdrawn.id, true, 0)
          const [binding] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, full.id)),
          )
          assert.strictEqual(binding?.approvalId, approved.id)
          assert.strictEqual(binding?.stage, 'approval')
          yield* db.use((d) =>
            d.update(users).set({ name: '修改后的名字' }).where(eq(users.id, reviewer)),
          )
          yield* approveStep(approved.id, 'first')
          yield* approveStep(approved.id, 'second')
          for (const resubmissionOf of [undefined, withdrawn.id]) {
            const rebind = yield* Effect.flip(
              asUser(
                owner,
                start({
                  businessType: 'export.users.full',
                  businessId: full.id,
                  ...(resubmissionOf ? { resubmissionOf } : {}),
                }),
              ),
            )
            assert.strictEqual(rebind.code, 'STATE_TRANSITION_CONFLICT')
          }
          yield* executeResult(approved.id, true, 0)
          const progress = yield* asUser(owner, detail(approved))
          assert.strictEqual(progress.executionStatus, 'succeeded')
          const adapters = yield* ApprovalBusinessAdapters
          yield* adapters['export.users.full']!.execute({
            instanceId: approved.id,
            businessId: full.id,
            businessVersion: progress.businessVersion,
            applicantId: owner,
            result: 'approved',
          })
          const jobRows = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.ownerId, owner)),
          )
          assert.lengthOf(jobRows, 5)
          const job = jobRows.find((row) => row.id === full.id)!
          assert.strictEqual(job.snapshotDigest, progress.businessVersion)
          const records = yield* db.use((d) =>
            d.select().from(exportRecords).where(eq(exportRecords.jobId, full.id)),
          )
          assert.include(
            records.flatMap((r) => r.cells),
            '审批复核人',
          )
          assert.notInclude(
            records.flatMap((r) => r.cells),
            '修改后的名字',
          )
          const result = yield* executeExportJob(
            { exportJobId: job.id, protocolVersion: 1 },
            'test-run',
          )
          assert.strictEqual(result.rowCount, 2)
          assert.isString(result.resourceId)
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('同一审批事件按批投递，重放只给新增收件人写信和推送', () =>
    harness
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
          const query = vi.spyOn(harness.pg, 'query')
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
      .pipe(Effect.scoped, Effect.provide(testLayer())),
  )

  it.effect('同一时刻的审批通知按 ID 续页，首条已读不影响后续未读页', () =>
    harness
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
          using query = vi.spyOn(harness.pg, 'query')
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('后续节点指派人数不足时记录原因并驳回，旧的空搜索导出任务也须经审批', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const oldJob = yield* asUser(
            owner,
            createUsersListExportJob({
              format: 'csv',
              columns: ['name'],
              filters: { keyword: '' },
            }),
          )
          yield* createDefinition('export.users.full', true)
          const result = yield* executeExportJob(
            { exportJobId: oldJob.id, protocolVersion: 1 },
            'test-run',
          )
          assert.strictEqual(result.outcome, 'approval')
          const [job] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, oldJob.id)),
          )
          assert.strictEqual(job?.resourceId, null)
          const instance = yield* asUser(
            owner,
            start({ businessType: 'export.users.full', businessId: oldJob.id }),
          )
          const first = (yield* asUser(reviewer, detail(instance))).currentNodeId!
          yield* asUser(reviewer, vote({ id: instance.id, nodeId: first, decision: 'approve' }))
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['approval:read'] })
              .where(eq(roles.id, reviewerRole)),
          )
          yield* inspectWaitingNode(instance.id, first)
          const ended = yield* asUser(owner, detail(instance))
          assert.strictEqual(ended.status, 'rejected')
          assert.isNull(ended.currentNodeId)
          assert.isTrue(ended.events.some((event) => event.kind === 'assignmentFailed'))
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['approval:read', 'approval:vote'] })
              .where(eq(roles.id, reviewerRole)),
          )
          const rebind = yield* Effect.flip(
            asUser(owner, start({ businessType: 'export.users.full', businessId: oldJob.id })),
          )
          assert.strictEqual(rebind.code, 'STATE_TRANSITION_CONFLICT')
          yield* executeResult(instance.id, true, 0)
          const jobs = yield* db.use((d) => d.select().from(exportJobs))
          assert.lengthOf(jobs, 1)
          assert.strictEqual(jobs[0]?.status, 'failed')
          assert.strictEqual(jobs[0]?.stage, 'done')
          assert.isNull(jobs[0]?.resourceId)
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('导出等待生成时全量范围被撤销，Worker 不生成产物', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* createDefinition('export.users.full', true)
          const full = yield* asUser(owner, createExportJob({ jobType: 'users', format: 'csv' }))
          assert.strictEqual(
            (yield* executeExportJob({ exportJobId: full.id, protocolVersion: 1 }, 'prepare'))
              .outcome,
            'approval',
          )
          const approved = yield* asUser(
            owner,
            start({ businessType: 'export.users.full', businessId: full.id }),
          )
          yield* approveStep(approved.id, 'first')
          yield* approveStep(approved.id, 'second')
          yield* executeResult(approved.id, true, 0)
          const [job] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.ownerId, owner)),
          )
          assert.strictEqual(job?.status, 'pending')

          const roleId = randomUUID()
          yield* db.use((d) =>
            d.insert(roles).values({
              id: roleId,
              name: '本人数据',
              code: 'approval-self-only',
              dataScope: 'SELF_ONLY',
              permissions: ['user:read', 'export:create'],
            }),
          )
          yield* db.use((d) => d.insert(userRoles).values({ userId: owner, roleId }))
          yield* db.use((d) =>
            d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)),
          )

          const failure = yield* Effect.flip(
            executeExportJob({ exportJobId: job!.id, protocolVersion: 1 }, 'test-run'),
          )
          assert.strictEqual(failure.code, 'DATA_SCOPE_DENIED')
          const [failed] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, job!.id)),
          )
          assert.strictEqual(failed?.status, 'failed')
          assert.isNull(failed?.resourceId)
        }),
      )
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('重试须能查看该单，撤销读权限的申请人和未参与的超管均不能重新入队', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('人工重试后，上一轮执行任务的末次补投不能耗尽本轮重试机会', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )

  it.effect('公告复核期间改稿后旧审批不能发布，重新送审才发布新稿', () =>
    harness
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
      .pipe(Effect.provide(testLayer())),
  )
})
