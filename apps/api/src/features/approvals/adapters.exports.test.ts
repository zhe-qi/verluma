import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import {
  cancelExportJob,
  createExportJob,
  createUsersListExportJob,
  executeExportJob,
} from '#features/exports/service'
import { DbService } from '#infra/db.layer'
import { CsvService } from '#infra/table-capabilities'
import {
  approveStep,
  asUser,
  createDefinition,
  owner,
  reviewer,
  reviewerRole,
  useApprovalFixture,
} from '#testing/approval-adapters-fixture'
import {
  approvalNodes,
  exportJobs,
  exportRecords,
  users,
  roles,
  userRoles,
} from '@verluma/db/schema'

import { ApprovalBusinessAdapters } from './ports.ts'
import { catalog, detail } from './queries.ts'
import { executeResult, inspectWaitingNode, remind, start, vote, withdraw } from './service.ts'

describe('全量用户导出审批', () => {
  const fixture = useApprovalFixture()
  const testLayer = () => Layer.merge(fixture.testLayer(), CsvService.layer)

  it.effect('缺少读取、发起或查看审批能力时拒绝受理，自助导出按实际范围核定', () =>
    fixture.harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { adapters } = yield* catalog()
          assert.deepInclude(adapters, { businessType: 'export.users.full', fields: ['rowCount'] })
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
    fixture.harness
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
    fixture.harness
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
    fixture.harness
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

  it.effect('后续节点指派人数不足时记录原因并驳回，旧的空搜索导出任务也须经审批', () =>
    fixture.harness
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
    fixture.harness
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
})
