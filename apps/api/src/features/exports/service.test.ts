import { createHash, randomUUID } from 'node:crypto'

import { assert, it as effectIt } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import { StorageService } from '#infra/storage.layer'
import { CsvService } from '#infra/table-capabilities'
import { transferPolicy } from '#infra/transfer-policy'
import { readSpreadsheet } from '#infra/transfer-sheet'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  auditLayerStub,
  hatchetLayerStub,
  inboxLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import {
  exportRecords,
  exportAttempts,
  exportJobs,
  outboxEvents,
  resources,
  roles,
  storageDeleteQueue,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleManifest } from './module.ts'
import {
  cleanupExportSnapshotsRepo,
  approveExportRepo,
  bindFullUserExportRepo,
  claimExportJobAtomicRepo,
  completeExportJobWithResourceRepo,
  finishFailedExportAttemptRepo,
  recoveryCandidatesRepo,
  saveSnapshotRepo,
} from './repo.ts'
import {
  createExportJob,
  executeExportJob,
  reconcileStaleExportJobs,
  getA2aExportJob,
  listA2aExportJobs,
  presignExportDownload,
  presignExportResourceDownload,
} from './service.ts'
import { createTasks } from './tasks.ts'

interface SseHarness {
  readonly events: SseEventMessage[]
  readonly layer: Layer.Layer<SseHubService>
}

/** 自定义 SSE 桩：记录事件，并可让指定事件在发布时抛出 Defect，模拟终态提交后推送中断 */
function makeSseHarness(options?: { readonly failEvents?: readonly string[] }): SseHarness {
  const events: SseEventMessage[] = []
  const layer = Layer.succeed(
    SseHubService,
    SseHubService.of({
      subscribe: () => () => {},
      publish: (_userId, message) => {
        events.push(message)
        if (options?.failEvents?.includes(message.event)) {
          return Effect.die(new Error(`模拟 SSE 发布失败：${message.event}`))
        }
        return Effect.void
      },
      publishAll: () => Effect.void,
      publishScope: () => Effect.void,
      publishNotice: () => Effect.void,
      disconnectUser: () => Effect.void,
      disconnectSession: () => Effect.void,
      disconnectScope: () => Effect.void,
      getStats: () => ({ totalConnections: 0, onlineUsers: 0, maxTotal: 5, maxPerUser: 5 }),
    }),
  )
  return { events, layer }
}

const adminActor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '系统超管',
  departmentId: SEED_IDS.deptHq,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}

const requestContext: RequestContext = {
  traceId: 'trace-exports-service-test',
  sessionId: 'sess-exports-service-test',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
  authMode: 'cookie',
  user: adminActor,
}

/** 断言 Exit 为失败并返回脱敏后的错误，避免在 Effect.gen 内写条件 expect */
function squashFailure<A, E>(exit: Exit.Exit<A, E>): unknown {
  expect(Exit.isFailure(exit)).toBe(true)
  return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
}

const moduleJobInput = {
  protocolVersion: 1,
  ownerId: SEED_IDS.userSuperAdmin,
  jobType: 'dicts' as const,
}

describe('exports 服务失败路径回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness({ rollbackIsolationLevel: 'repeatable read' })
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function buildTestLayer(
    inbox: DeliveredUserNotification[],
    sse: SseHarness,
    audits?: AuditLogInput[],
  ) {
    return Layer.mergeAll(
      harness.dbLayer,
      auditLayerStub(audits),
      AuthzService.layer,
      storageLayerStub(),
      CsvService.layer,
      inboxLayerStub(inbox),
      hatchetLayerStub(),
      sse.layer,
      Layer.succeed(CurrentActor, adminActor),
      Layer.succeed(CurrentRequestContext, requestContext),
    )
  }

  async function runScenario<E, R>(
    options: { readonly failEvents?: readonly string[] } | undefined,
    build: (context: {
      readonly inbox: DeliveredUserNotification[]
      readonly sse: SseHarness
    }) => Effect.Effect<void, E, R>,
  ): Promise<{ inbox: DeliveredUserNotification[]; sse: SseHarness }> {
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness(options)
    await Effect.runPromise(
      harness
        .runInRollbackTx(() => build({ inbox, sse }))
        .pipe(Effect.provide(buildTestLayer(inbox, sse))) as Effect.Effect<void, E, never>,
    )
    return { inbox, sse }
  }

  effectIt.effect('新建拒绝非法或未知筛选，合法筛选只冻结匹配行', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const jobs = db.use((d) =>
            d.select({ id: exportJobs.id }).from(exportJobs).orderBy(exportJobs.id),
          )
          const before = yield* jobs
          const invalid: Record<string, string | boolean>[] = [
            { status: 'enabled' },
            { status: 'active', unknown: true },
            { keyword: '   ' },
          ]
          for (const filters of invalid) {
            const error = yield* Effect.flip(
              createExportJob({ jobType: 'dicts', format: 'csv', filters }),
            )
            assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
          }
          assert.deepEqual(yield* jobs, before)
          yield* db.executeRows(sql`INSERT INTO dict_types(code, name, status)
        VALUES ('wf_selected', '筛选一', 'active'), ('wf_ignored', '筛选二', 'disabled')`)
          const valid = yield* createExportJob({
            jobType: 'dicts',
            format: 'csv',
            filters: { status: 'active', keyword: '  wf_  ' },
          })
          assert.deepEqual(valid.filters, { status: 'active', keyword: 'wf_' })
          const generated = yield* executeExportJob(
            { exportJobId: valid.id, protocolVersion: 1 },
            'filtered',
          )
          assert.strictEqual(generated.rowCount, 1)
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('无法登记投递意图时回滚导出任务', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const jobs = db.use((d) =>
        d.select({ id: exportJobs.id }).from(exportJobs).orderBy(exportJobs.id),
      )
      const before = yield* jobs
      const error = yield* Effect.acquireUseRelease(
        Effect.promise(() => harness.pg.exec('REVOKE INSERT ON outbox_events FROM app_user')),
        () => Effect.flip(createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })),
        () => Effect.promise(() => harness.pg.exec('GRANT INSERT ON outbox_events TO app_user')),
      )
      assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
      assert.deepEqual(yield* jobs, before)
      assert.isEmpty(yield* db.use((d) => d.select({ id: outboxEvents.id }).from(outboxEvents)))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('结束尝试写入失败时回滚任务状态，同一 Worker 可再次回写', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const id = randomUUID()
      const deadlineAt = (yield* currentInstant).add({ minutes: 1 })
      yield* Effect.acquireUseRelease(
        db.use((d) => d.insert(exportJobs).values({ ...moduleJobInput, id, deadlineAt })),
        () =>
          Effect.gen(function* () {
            const claimed = yield* claimExportJobAtomicRepo(id, randomUUID())
            assert.isNotNull(claimed)
            const finish = finishFailedExportAttemptRepo(id, claimed!.attemptId, {
              status: 'failed',
              errorMessage: '模拟导出失败',
            })
            const error = yield* Effect.acquireUseRelease(
              Effect.promise(() =>
                harness.pg.exec(
                  'ALTER TABLE export_attempts ADD CONSTRAINT fail_attempt_end CHECK (ended_at IS NULL) NOT VALID',
                ),
              ),
              () => Effect.flip(finish),
              () =>
                Effect.promise(() =>
                  harness.pg.exec('ALTER TABLE export_attempts DROP CONSTRAINT fail_attempt_end'),
                ),
            )
            assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
            const [job] = yield* db.use((d) =>
              d.select().from(exportJobs).where(eq(exportJobs.id, id)),
            )
            assert.strictEqual(job!.status, 'running')
            assert.isTrue(yield* finish)
          }),
        () => db.use((d) => d.delete(exportJobs).where(eq(exportJobs.id, id))).pipe(Effect.orDie),
      )
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  effectIt.effect('第六次领取才生成快照，审批通过后仍可领取一次发布任务', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = randomUUID()
          const instanceId = randomUUID()
          const deadlineAt = (yield* currentInstant).add({ minutes: 1 })
          yield* db.use((d) =>
            d.insert(exportJobs).values({
              ...moduleJobInput,
              jobType: 'users',
              id,
              attempts: 5,
              deadlineAt,
            }),
          )
          const claimed = yield* claimExportJobAtomicRepo(id, randomUUID())
          assert.strictEqual(claimed?.attempts, 6)
          const snapshotDigest = 'a'.repeat(64)
          yield* saveSnapshotRepo(
            claimed!,
            claimed!.attemptId,
            {
              snapshotDigest,
              headers: [],
              filters: {},
              rowCount: 0,
              snapshotExpiresAt: deadlineAt,
            },
            true,
          )
          yield* bindFullUserExportRepo({
            businessId: id,
            instanceId,
            applicantId: adminActor.id,
            businessVersion: snapshotDigest,
            resubmissionOf: null,
          })
          yield* approveExportRepo(id, instanceId, deadlineAt)
          const publish = yield* claimExportJobAtomicRepo(id, randomUUID())
          assert.strictEqual(publish?.stage, 'publish')
          assert.strictEqual(publish?.attempts, 7)
          assert.isTrue(
            yield* finishFailedExportAttemptRepo(id, publish!.attemptId, { status: 'pending' }),
          )
          assert.isNull(yield* claimExportJobAtomicRepo(id, randomUUID()))
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  effectIt.effect('A2A 列表及详情以来源列为准', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const [admin, a2a] = yield* db.use((d) =>
        d
          .insert(exportJobs)
          .values([
            {
              ownerId: adminActor.id,
              jobType: 'dicts',
              source: 'admin',
              protocolVersion: 1,
              filters: { keyword: '字典' },
            },
            {
              ownerId: adminActor.id,
              jobType: 'dicts',
              protocolVersion: 1,
              source: 'a2a',
              filters: null,
            },
          ])
          .returning({ id: exportJobs.id }),
      )
      const denied = yield* Effect.flip(getA2aExportJob(admin!.id))
      assert.strictEqual(denied.status, 404)
      const visible = yield* getA2aExportJob(a2a!.id)
      assert.strictEqual(visible.id, a2a!.id)
      const adminPage = yield* listA2aExportJobs({ limit: 1, id: admin!.id }, false)
      assert.isEmpty(adminPage.items)
      const a2aPage = yield* listA2aExportJobs({ limit: 1, id: a2a!.id }, false)
      assert.deepEqual(
        a2aPage.items.map(({ job }) => job.id),
        [a2a!.id],
      )
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('任务读限本人时可下载本人的全量文件，业务读取收窄后拒绝生成和签发', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const restrict = (permission: 'user:read' | 'export:read') =>
            db.use((d) =>
              d
                .update(roles)
                .set({
                  dataScope: 'ALL',
                  permissions: ['user:read', 'export:create', 'export:read'],
                  scopeOverrides: [{ permission, dataScope: 'SELF_ONLY', customDepartmentIds: [] }],
                })
                .where(eq(roles.id, SEED_IDS.roleMember)),
            )
          const create = Effect.gen(function* () {
            const actor = (yield* loadPrincipalFromDb(SEED_IDS.userMember, true))!
            const job = yield* createExportJob({
              jobType: 'users',
              format: 'csv',
              filters: {},
            }).pipe(
              Effect.provideService(CurrentActor, actor),
              Effect.provideService(CurrentRequestContext, { ...requestContext, user: actor }),
            )
            return { job, actor }
          })
          const generate = (exportJobId: string) =>
            executeExportJob({ exportJobId, protocolVersion: 1 }, randomUUID())

          yield* restrict('user:read')
          const earlier = yield* create
          yield* restrict('export:read')
          const limited = yield* generate(earlier.job.id)
          assert.include(limited, { outcome: 'succeeded', rowCount: 1 })
          const { job, actor } = yield* create
          const pending = yield* create
          const full = yield* generate(job.id)
          assert.include(full, { outcome: 'succeeded', rowCount: 2 })
          const download = presignExportDownload(job.id).pipe(
            Effect.provideService(CurrentActor, actor),
          )
          const byResource = presignExportResourceDownload(full.resourceId!).pipe(
            Effect.provideService(CurrentActor, actor),
          )
          assert.strictEqual((yield* download).resourceId, full.resourceId)
          assert.strictEqual((yield* byResource).jobId, job.id)

          yield* restrict('user:read')
          assert.strictEqual((yield* Effect.flip(download)).code, 'DATA_SCOPE_DENIED')
          assert.strictEqual((yield* Effect.flip(byResource)).code, 'DATA_SCOPE_DENIED')
          assert.strictEqual(
            (yield* Effect.flip(generate(pending.job.id))).code,
            'DATA_SCOPE_DENIED',
          )
          const own = yield* presignExportDownload(earlier.job.id).pipe(
            Effect.provideService(CurrentActor, actor),
          )
          assert.strictEqual(own.resourceId, limited.resourceId)
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  it('要求强制改密后，旧会话无法从任务或资源入口重新签发导出文件', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const { id } = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        yield* executeExportJob({ exportJobId: id, protocolVersion: 1 }, randomUUID())
        const { resourceId } = yield* presignExportDownload(id)
        using query = vi.spyOn(harness.pg, 'query')
        yield* presignExportResourceDownload(resourceId)
        assert.lengthOf(
          query.mock.calls.filter(([text]) => /^select/i.test(text)),
          3,
        )
        yield* db.use((d) =>
          d.update(users).set({ mustChangePassword: true }).where(eq(users.id, adminActor.id)),
        )
        const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
        for (const download of [
          presignExportDownload(id),
          presignExportResourceDownload(resourceId),
        ]) {
          const denied = yield* download.pipe(
            Effect.provideService(StorageService, { ...storage, presignDownload: sign }),
            Effect.flip,
          )
          assert.equal(denied.code, 'PASSWORD_CHANGE_REQUIRED')
        }
        expect(sign).not.toHaveBeenCalled()
      }),
    )
  })

  it('导出资源与任务归属不一致或尚未上传时拒绝签发', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const { id } = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        yield* executeExportJob({ exportJobId: id, protocolVersion: 1 }, randomUUID())
        const { resourceId } = yield* presignExportDownload(id)
        for (const change of [
          { ownerId: SEED_IDS.userMember },
          { ownerId: adminActor.id, status: 'pending' as const },
        ]) {
          yield* db.use((d) => d.update(resources).set(change).where(eq(resources.id, resourceId)))
          assert.equal((yield* Effect.flip(presignExportDownload(id))).code, 'NOT_FOUND')
        }
      }),
    )
  })

  effectIt.effect('旧版行级导出即使当前拥有全部范围也不得生成或重新签发', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const create = createExportJob({ jobType: 'users', format: 'csv', filters: {} })
          const completed = yield* create
          const pending = yield* create
          const generate = (exportJobId: string) =>
            executeExportJob({ exportJobId, protocolVersion: 1 }, randomUUID())
          const result = yield* generate(completed.id)
          assert.strictEqual(
            (yield* presignExportDownload(completed.id)).resourceId,
            result.resourceId,
          )
          for (const id of [completed.id, pending.id]) {
            yield* db.use((d) =>
              d
                .update(exportJobs)
                .set({ filters: { _exportScope: { kind: 'ALL' } } })
                .where(eq(exportJobs.id, id)),
            )
          }
          assert.strictEqual(
            (yield* Effect.flip(presignExportDownload(completed.id))).code,
            'DATA_SCOPE_DENIED',
          )
          assert.strictEqual((yield* Effect.flip(generate(pending.id))).code, 'DATA_SCOPE_DENIED')
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('worker 拒绝已撤销 export:create 的任务，已生成文件也复核当前范围', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const completed = yield* createExportJob({
            jobType: 'users',
            format: 'csv',
            filters: {},
          })
          yield* executeExportJob({ exportJobId: completed.id, protocolVersion: 1 }, 'test-run')
          const pending = yield* createExportJob({ jobType: 'users', format: 'csv', filters: {} })
          yield* db.use((d) =>
            d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, adminActor.id)),
          )
          yield* db.use((d) =>
            d
              .update(roles)
              .set({
                dataScope: 'SELF_ONLY',
                permissions: ['user:read', 'export:read'],
              })
              .where(eq(roles.id, SEED_IDS.roleSuperAdmin)),
          )

          const execute = yield* Effect.exit(
            executeExportJob({ exportJobId: pending.id, protocolVersion: 1 }, 'test-run'),
          )
          assert.deepInclude(squashFailure(execute), { code: 'FORBIDDEN', status: 403 })
          const [rejected] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, pending.id)),
          )
          assert.include(rejected, { status: 'failed', resourceId: null })
          const sign = yield* Effect.exit(presignExportDownload(completed.id))
          assert.deepInclude(squashFailure(sign), { code: 'DATA_SCOPE_DENIED', status: 403 })
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('单条巡检名额会在未知执行后轮转，不能误杀或饿死后续过期任务', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const first = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
          const claimed = yield* claimExportJobAtomicRepo(first.id, 'unreachable')
          const second = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
          const past = (yield* currentInstant).subtract({ hours: 2 })
          yield* db.executeRows(
            sql`update export_jobs set deadline_at=${past.toString()}::timestamptz,updated_at=${past.toString()}::timestamptz where id in (${first.id}::uuid,${second.id}::uuid)`,
          )
          yield* db.executeRows(
            sql`update export_attempts set updated_at=${past.toString()}::timestamptz where id=${claimed!.attemptId}::uuid`,
          )
          yield* db.executeRows(
            sql`update export_jobs set updated_at=updated_at+interval '1 minute' where id=${second.id}::uuid`,
          )
          assert.strictEqual((yield* reconcileStaleExportJobs({ limit: 1 })).failedStuckCount, 0)
          assert.strictEqual((yield* reconcileStaleExportJobs({ limit: 1 })).failedStuckCount, 1)
          const [stillRunning] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, first.id)),
          )
          assert.strictEqual(stillRunning?.status, 'running')
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  it('已投递但无人领取的任务补投后排到末尾，批量为一也不阻塞下一项', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const now = yield* currentInstant
        const ids = []
        for (const minutes of [25, 20]) {
          const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
          ids.push(job.id)
          const past = now.subtract({ minutes })
          yield* db.executeRows(
            sql`update export_jobs set updated_at=${past.toString()}::timestamptz where id=${job.id}::uuid`,
          )
        }
        for (const id of ids) {
          yield* db.use((d) =>
            d
              .update(outboxEvents)
              .set({ deliveredAt: now })
              .where(eq(outboxEvents.taskName, 'system.export.generate-file')),
          )
          const result = yield* reconcileStaleExportJobs({ limit: 1, pendingStaleMs: 60000 })
          assert.strictEqual(result.redispatchedCount, 1)
          const [job] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, id)),
          )
          assert.isTrue(Temporal.Instant.compare(job!.updatedAt, now) >= 0)
        }
      }),
    )
  })

  effectIt.effect('无版本任务不能领取，不能以当前协议继续旧任务', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [old] = yield* db.use((d) =>
            d
              .insert(exportJobs)
              .values({ ...moduleJobInput, protocolVersion: null })
              .returning(),
          )
          assert.isNull(yield* claimExportJobAtomicRepo(old!.id, 'old'))
          assert.strictEqual(
            (yield* executeExportJob({ exportJobId: old!.id, protocolVersion: 1 }, 'test-run'))
              .outcome,
            'skipped',
          )
          assert.isEmpty(yield* db.use((d) => d.select().from(resources)))
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('时钟回拨后领取版本仍递增，旧 Worker 和未超时的巡检都不能结束新尝试', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
          yield* db.use((d) =>
            d
              .update(exportJobs)
              .set({ updatedAt: sql`${exportJobs.updatedAt} + interval '500 microseconds'` })
              .where(eq(exportJobs.id, job.id)),
          )
          const first = yield* claimExportJobAtomicRepo(job.id, randomUUID())
          assert.isNotNull(first)
          assert.strictEqual(first!.updatedAt.epochNanoseconds % 1_000_000n, 0n)
          const cutoff = first!.updatedAt.add({ milliseconds: 100 })

          yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 1000)
          assert.isTrue(
            yield* finishFailedExportAttemptRepo(job.id, first!.attemptId, { status: 'pending' }),
          )
          const second = yield* claimExportJobAtomicRepo(job.id, randomUUID())
          assert.isNotNull(second)
          assert.strictEqual(Temporal.Instant.compare(second!.updatedAt, first!.updatedAt), 1)
          assert.strictEqual(Temporal.Instant.compare(second!.updatedAt, cutoff), -1)
          assert.notStrictEqual(first!.attemptId, second!.attemptId)
          assert.strictEqual(second!.attempts, 2)
          assert.isFalse(
            yield* finishFailedExportAttemptRepo(job.id, first!.attemptId, {
              status: 'failed',
              errorMessage: '旧 Worker 结束',
            }),
          )
          const objectKey = 'exports/stale-attempt.csv'
          const stale = yield* Effect.flip(
            db.withTransaction(
              completeExportJobWithResourceRepo({
                jobId: job.id,
                attemptId: first!.attemptId,
                filters: {},
                ownerId: adminActor.id,
                departmentId: null,
                objectKey,
                filename: 'stale.csv',
                mimeType: 'text/csv',
                sizeBytes: 1,
                checksumSha256: 'a'.repeat(64),
                etag: null,
                versionId: null,
                rowCount: 1,
              }),
            ),
          )
          assert.include(stale, { code: 'STATE_TRANSITION_CONFLICT', status: 409 })
          assert.isEmpty(
            yield* db.use((d) =>
              d.select().from(resources).where(eq(resources.objectKey, objectKey)),
            ),
          )
          const [current] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
          )
          assert.strictEqual(current?.status, 'running')
          assert.strictEqual(current?.attemptId, second!.attemptId)
          assert.isTrue(
            yield* finishFailedExportAttemptRepo(job.id, second!.attemptId, {
              status: 'failed',
              errorMessage: '次数耗尽',
            }),
          )
          assert.isFalse(
            yield* finishFailedExportAttemptRepo(job.id, second!.attemptId, {
              status: 'failed',
              errorMessage: '重复完成',
            }),
          )
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('不设配额时完整导出 5001 条，设置配额时拒绝截断', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.executeRows(sql`INSERT INTO dict_types (code, name)
        SELECT 'BOUND-' || n::text, '边界字典' FROM generate_series(1, 5001) AS n`)
          const job = yield* createExportJob({
            jobType: 'dicts',
            format: 'csv',
            filters: { keyword: 'BOUND-' },
          })
          const unrestricted = yield* createExportJob({
            jobType: 'dicts',
            format: 'csv',
            filters: { keyword: 'BOUND-' },
          })
          const file = yield* executeExportJob(
            { exportJobId: unrestricted.id, protocolVersion: 1 },
            'large',
          )
          assert.strictEqual(file.rowCount, 5001)
          const policy = yield* transferPolicy('dicts')
          yield* db.use((d) =>
            d
              .update(exportJobs)
              .set({ policy: { ...policy, maxRows: 5000 } })
              .where(eq(exportJobs.id, job.id)),
          )
          const exit = yield* Effect.exit(
            executeExportJob({ exportJobId: job.id, protocolVersion: 1 }, 'test-run'),
          )
          assert.deepInclude(squashFailure(exit), { code: 'UNPROCESSABLE_ENTITY' })
          const [row] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
          )
          assert.strictEqual(row?.status, 'failed')
          assert.isNull(row?.resourceId)
          assert.include(row.errorMessage, '超过冻结预算')
          assert.strictEqual(row.errorCode, 'UNPROCESSABLE_ENTITY')
          assert.strictEqual(row.attempts, 1)
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  for (const recover of [true, false]) {
    effectIt.effect(recover ? '上传重试成功只发成功通知' : '上传重试耗尽只发一次失败通知', () => {
      const inbox: DeliveredUserNotification[] = []
      const sse = makeSseHarness()
      return harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const [task] = createTasks()
            const storage = yield* StorageService
            const db = yield* DbService
            const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
            const [intent] = yield* db.use((d) =>
              d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, job.id)),
            )
            for (let attempt = 1; attempt <= task.retries + 1; attempt++) {
              const success = recover && attempt === 2
              const ctx = {
                attempt,
                taskName: task.name,
                runId: 'retry-test',
                traceId: 'retry-test',
                signal: new AbortController().signal,
              }
              const result = yield* Effect.exit(
                task.execute(intent!.input, ctx).pipe(
                  Effect.provideService(
                    StorageService,
                    success
                      ? storage
                      : {
                          ...storage,
                          stage: () =>
                            appError('INTERNAL_SERVER_ERROR', undefined, {
                              message: '内部存储地址',
                              why: '内部存储凭据',
                              cause: new Error('内部存储详情'),
                            }),
                        },
                  ),
                ),
              )
              const [row] = yield* db.use((d) =>
                d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
              )
              assert.strictEqual(Exit.isSuccess(result), success)
              if (Exit.isFailure(result)) {
                const failure = squashFailure(result)
                assert.deepInclude(failure, { code: 'INTERNAL_SERVER_ERROR' })
                assert.notInclude(JSON.stringify([failure, row, inbox]), '内部存储')
                if (attempt > task.retries) {
                  assert.deepInclude(failure, { retryable: false })
                } else {
                  assert.notProperty(failure as object, 'retryable')
                }
              }
              if (success || attempt > task.retries) {
                assert.strictEqual(row?.status, success ? 'succeeded' : 'failed')
                assert.deepEqual(
                  inbox.map((item) => item.title),
                  [success ? '异步导出已完成' : '异步导出失败'],
                )
                assert.deepEqual(
                  sse.events.map((event) => event.event),
                  [success ? 'export.completed' : 'export.failed'],
                )
                return
              }
              assert.strictEqual(row?.status, 'pending')
              assert.isEmpty(inbox)
              assert.isEmpty(sse.events)
            }
          }),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse)))
    })
  }

  effectIt.effect('排队耗去大部分时间后按剩余预算中断存储，禁止重试和发布', () => {
    const inbox: DeliveredUserNotification[] = []
    return Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
      const deadline = (yield* currentInstant).add({ seconds: 3 })
      yield* db.use((d) =>
        d.update(exportJobs).set({ deadlineAt: deadline }).where(eq(exportJobs.id, job.id)),
      )
      const entered = yield* Deferred.make<void>()
      let closed = false
      const worker = yield* Effect.forkChild(
        executeExportJob({ exportJobId: job.id, protocolVersion: 1 }, 'timeout', true).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            stage: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    closed = true
                  }),
                ),
              ),
          }),
        ),
      )
      yield* Deferred.await(entered)
      yield* TestClock.adjust(2100)
      assert.isTrue(Exit.isFailure(yield* Fiber.await(worker)))
      assert.isTrue(closed)
      const [row] = yield* db.use((d) =>
        d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
      )
      assert.deepInclude(row, {
        status: 'failed',
        errorCode: 'DEADLINE_EXCEEDED',
        errorMessage: '文件处理阶段已超时',
        attempts: 1,
        resourceId: null,
      })
      assert.lengthOf(inbox, 1)
    }).pipe(Effect.provide(buildTestLayer(inbox, makeSseHarness())))
  })

  effectIt.effect('旧执行迟到上传时只清理自己的对象，新执行发布的版本和通知保持唯一', () => {
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()
    return Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
      const input = { exportJobId: job.id, protocolVersion: 1 as const }
      const started = yield* Deferred.make<string>()
      const release = yield* Deferred.make<void>()
      const old = yield* Effect.forkChild(
        executeExportJob(input, 'old').pipe(
          Effect.provideService(StorageService, {
            ...storage,
            stage: (request) =>
              Deferred.succeed(started, request.objectKey).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(() => storage.stage(request)),
              ),
          }),
        ),
      )
      const oldKey = yield* Deferred.await(started)
      const [claimed] = yield* db.use((d) =>
        d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
      )
      assert.isTrue(
        yield* finishFailedExportAttemptRepo(job.id, claimed!.attemptId!, { status: 'pending' }),
      )
      const next = yield* executeExportJob(input, 'new')
      assert.strictEqual(next.outcome, 'succeeded')
      yield* Deferred.succeed(release, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.await(old)))
      const [resource] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, next.resourceId!)),
      )
      assert.notStrictEqual(resource!.objectKey, oldKey)
      assert.isNotNull(yield* storage.headObject(resource!.objectKey))
      assert.isNull(yield* storage.headObject(oldKey))
      assert.deepEqual(
        inbox.map((item) => item.title),
        ['异步导出已完成'],
      )
      assert.deepEqual(
        sse.events.map((item) => item.event),
        ['export.completed'],
      )
    }).pipe(Effect.provide(buildTestLayer(inbox, sse)))
  })

  effectIt.effect('上传已写入对象时中断导出，清理文件并即时结束任务，重复投递不再执行', () => {
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()
    return Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
      const uploaded = yield* Deferred.make<string>()
      const release = yield* Deferred.make<void>()
      const worker = yield* Effect.forkChild(
        executeExportJob({ exportJobId: job!.id, protocolVersion: 1 }, 'test-run', true).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            stage: (input) =>
              storage.stage(input).pipe(
                Effect.tap(({ objectKey }) => Deferred.succeed(uploaded, objectKey)),
                Effect.tap(() => Deferred.await(release)),
              ),
          }),
        ),
      )
      const objectKey = yield* Deferred.await(uploaded)
      yield* Effect.forkChild(Fiber.interrupt(worker), { startImmediately: true })
      yield* Deferred.succeed(release, undefined)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(worker)))
      assert.isNull(yield* storage.headObject(objectKey))
      const [row] = yield* db.use((d) =>
        d.select().from(exportJobs).where(eq(exportJobs.id, job!.id)),
      )
      assert.strictEqual(row?.status, 'failed')
      assert.isNull(row?.resourceId)
      assert.instanceOf(row.completedAt, Temporal.Instant)
      assert.strictEqual(
        (yield* executeExportJob({ exportJobId: job!.id, protocolVersion: 1 }, 'test-run')).outcome,
        'skipped',
      )
      assert.deepEqual(
        inbox.map((item) => item.title),
        ['异步导出失败'],
      )
      assert.deepEqual(
        sse.events.map((event) => event.event),
        ['export.failed'],
      )
    }).pipe(Effect.provide(buildTestLayer(inbox, sse)))
  })

  for (const deleteFails of [false, true]) {
    effectIt.effect(
      deleteFails ? '导出落库失败且彻底删除失败时入队' : '导出落库失败时彻底删除对象版本',
      () =>
        harness
          .runInRollbackTx(() =>
            Effect.gen(function* () {
              const db = yield* DbService
              const storage = yield* StorageService
              const inbox = yield* InboxService
              const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
              const deleteObject = vi.fn<typeof storage.deleteObject>((key, options) =>
                deleteFails
                  ? appError('INTERNAL_SERVER_ERROR')
                  : storage.deleteObject(key, options),
              )
              const error = appError('INTERNAL_SERVER_ERROR', undefined, {
                why: '模拟导出登记回滚',
              })
              const exit = yield* executeExportJob(
                { exportJobId: job.id, protocolVersion: 1 },
                'test-run',
              ).pipe(
                Effect.provideService(StorageService, { ...storage, deleteObject }),
                Effect.provideService(InboxService, {
                  deliver: (input) =>
                    input.meta?.['status'] === 'succeeded' ? error : inbox.deliver(input),
                }),
                Effect.exit,
              )
              const failure = squashFailure(exit)
              assert.deepInclude(failure, {
                code: error.code,
                status: error.status,
                retryable: false,
              })
              assert.notInclude(JSON.stringify(failure), '模拟导出登记回滚')
              const [deleted] = deleteObject.mock.calls
              const objectKey = deleted?.[0] ?? ''
              assert.match(objectKey, /^exports\/scoped\//)
              assert.deepEqual(deleteObject.mock.calls, [[objectKey, { purgeVersions: true }]])
              const [state] = yield* db.use((d) =>
                d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
              )
              assert.strictEqual(state?.status, 'failed')
              assert.isNull(state?.resourceId)
              assert.isEmpty(
                yield* db.use((d) =>
                  d.select().from(resources).where(eq(resources.objectKey, objectKey)),
                ),
              )
              const queue = yield* db.use((d) =>
                d
                  .select({
                    objectKey: storageDeleteQueue.objectKey,
                    resourceId: storageDeleteQueue.resourceId,
                  })
                  .from(storageDeleteQueue)
                  .where(eq(storageDeleteQueue.objectKey, objectKey)),
              )
              assert.deepEqual(queue, deleteFails ? [{ objectKey, resourceId: null }] : [])
            }),
          )
          .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
    )
  }

  it('正常失败跃迁（running -> failed）时发送失败站内信与 export.failed', async () => {
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        const db = yield* DbService
        // 发起后停用主体，使 Worker 在权限复核阶段失败，触发 running -> failed 真实跃迁
        yield* db.use((d) =>
          d.update(users).set({ status: 'disabled' }).where(eq(users.id, adminActor.id)),
        )

        const [task] = createTasks()
        const [intent] = yield* db.use((d) =>
          d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, job.id)),
        )
        const exit = yield* Effect.exit(
          task.execute(
            { ...intent!.input, outboxEventId: intent!.id },
            {
              attempt: 1,
              taskName: task.name,
              runId: 'disabled-test',
              traceId: 'disabled-test',
              signal: new AbortController().signal,
            },
          ),
        )
        expect(squashFailure(exit)).toMatchObject({ code: 'ACCOUNT_DISABLED' })

        const [row] = yield* db.use((d) =>
          d.select({ status: exportJobs.status }).from(exportJobs).where(eq(exportJobs.id, job.id)),
        )
        expect(row?.status).toBe('failed')
      }),
    )

    expect(inbox.some((item) => item.title === '异步导出失败')).toBe(true)
    expect(sse.events.some((event) => event.event === 'export.failed')).toBe(true)
  })

  it('登记事务提交成功但确认丢失时不删除已发布对象，重投不重复通知', async () => {
    const { inbox } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        const input = { exportJobId: job.id, protocolVersion: 1 as const }
        let lost = false
        const result = yield* Effect.exit(
          executeExportJob(input, 'test-run', true).pipe(
            Effect.provideService(DbService, {
              ...db,
              withTransaction: (effect, options) =>
                db.withTransaction(effect, options).pipe(
                  Effect.tap((value) => {
                    if (!lost && typeof value === 'string') {
                      lost = true
                      return appError('INTERNAL_SERVER_ERROR', undefined, {
                        why: '模拟提交确认丢失',
                      })
                    }
                    return Effect.void
                  }),
                ),
            }),
          ),
        )
        assert.isTrue(lost)
        assert.isTrue(Exit.isFailure(result))
        const [row] = yield* db.use((d) =>
          d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
        )
        assert.strictEqual(row?.status, 'succeeded')
        const [resource] = yield* db.use((d) =>
          d.select().from(resources).where(eq(resources.id, row!.resourceId!)),
        )
        assert.isNotNull(yield* storage.headObject(resource!.objectKey))
        assert.strictEqual((yield* executeExportJob(input, 'redelivery')).outcome, 'skipped')
      }),
    )
    expect(inbox.map((item) => item.title)).toEqual(['异步导出已完成'])
  })

  it('终态提交后 SSE 中断时不再补发失败站内信与 export.failed', async () => {
    const { inbox, sse } = await runScenario({ failEvents: ['export.completed'] }, () =>
      Effect.gen(function* () {
        const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        const exit = yield* Effect.exit(
          executeExportJob({ exportJobId: job.id, protocolVersion: 1 }, 'test-run'),
        )
        // 成功通知已落库发送，但推送 Defect 使 Worker 以失败退出
        expect(Exit.isFailure(exit)).toBe(true)

        const db = yield* DbService
        const [row] = yield* db.use((d) =>
          d.select({ status: exportJobs.status }).from(exportJobs).where(eq(exportJobs.id, job.id)),
        )
        expect(row?.status).toBe('succeeded')
      }),
    )

    expect(inbox.some((item) => item.title === '异步导出失败')).toBe(false)
    expect(inbox.some((item) => item.title === '异步导出已完成')).toBe(true)
    expect(sse.events.some((event) => event.event === 'export.failed')).toBe(false)
  })

  it('XLSX 导出生成可回读的文件并记录完成审计', async () => {
    const audits: AuditLogInput[] = []
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()
    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const storage = yield* StorageService
            const job = yield* createExportJob({ jobType: 'dicts', format: 'xlsx', filters: {} })

            const result = yield* executeExportJob(
              { exportJobId: job.id, protocolVersion: 1 },
              'test-run',
            )
            expect(result.outcome).toBe('succeeded')

            const [row] = yield* db.use((d) =>
              d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
            )
            expect(row?.resourceId).not.toBeNull()
            expect(row?.source).toBe('admin')

            const [resource] = yield* db.use((d) =>
              d.select().from(resources).where(eq(resources.id, row!.resourceId!)),
            )
            expect(resource?.mimeType).toBe(
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            )

            const uploaded = yield* storage.getObject(resource!.objectKey)
            expect(uploaded).not.toBeNull()
            const parsed: { headers: readonly string[]; rows: (readonly string[])[] } = {
              headers: [],
              rows: [],
            }
            yield* readSpreadsheet(
              {
                objectKey: resource!.objectKey,
                etag: resource!.etag,
                versionId: resource!.versionId,
                checksumSha256: resource!.checksumSha256!,
                sizeBytes: resource!.sizeBytes,
                format: 'xlsx',
                policy: yield* transferPolicy('dicts'),
              },
              (batch) =>
                Effect.sync(() => {
                  parsed.headers = batch.headers
                  parsed.rows.push(...batch.rows.map((row) => row.fields))
                }),
            )
            expect(parsed.headers).toEqual(['编码', '名称', '状态', '排序号', '创建时间'])
            expect(parsed.rows).toHaveLength(result.rowCount)
            const checksumSha256 = createHash('sha256').update(uploaded!).digest('hex')
            expect(resource?.purpose).toBe('export_artifact')
            expect(resource?.versionId).toBeTruthy()
            expect(resource?.checksumSha256).toBe(checksumSha256)

            const completion = audits.find((entry) => entry.action === 'export:complete')
            expect(completion?.resourceType).toBe('export_job')
            expect(completion?.resourceId).toBe(job.id)
            expect(completion?.afterSnapshot).toMatchObject({
              jobId: job.id,
              ownerId: adminActor.id,
              jobType: 'dicts',
              format: 'xlsx',
              resourceId: resource!.id,
              checksumSha256,
              rowCount: row?.rowCount,
            })
          }),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse, audits))) as Effect.Effect<
        void,
        never,
        never
      >,
    )
  })

  it('CSV 导出保留 BOM、表头和数据列，并记录完成审计', async () => {
    const audits: AuditLogInput[] = []
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()

    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const storage = yield* StorageService
            const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })

            const result = yield* executeExportJob(
              { exportJobId: job.id, protocolVersion: 1 },
              'test-run',
            )
            expect(result.outcome).toBe('succeeded')

            const [resource] = yield* db.use((d) =>
              d.select().from(resources).where(eq(resources.id, result.resourceId!)),
            )
            expect(resource?.mimeType).toBe('text/csv')
            const body = yield* storage.getObject(resource!.objectKey)
            expect(body).not.toBeNull()

            // BOM 必须由字节层保证，`TextDecoder` 默认会吞掉 BOM 故先比字节
            expect([...body!.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
            const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(body!)
            expect(text.startsWith('\uFEFF')).toBe(true)
            const lines = text.slice(1).replace(/\r\n$/u, '').split('\r\n')
            // 表头与每行列数保持业务原样，严禁插入任何水印行/列破坏导入解析
            expect(lines[0]).toBe('编码,名称,状态,排序号,创建时间')
            expect(lines).toHaveLength(result.rowCount + 1)
            for (const line of lines) {
              expect(line.split(',')).toHaveLength(5)
            }

            const checksumSha256 = createHash('sha256').update(body!).digest('hex')
            expect(resource?.checksumSha256).toBe(checksumSha256)

            const completion = audits.find((entry) => entry.action === 'export:complete')
            expect(completion?.afterSnapshot).toMatchObject({
              jobId: job.id,
              ownerId: adminActor.id,
              jobType: 'dicts',
              format: 'csv',
              resourceId: resource!.id,
              checksumSha256,
              rowCount: result.rowCount,
            })
          }),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse, audits))) as Effect.Effect<
        void,
        never,
        never
      >,
    )
  })

  effectIt.effect('快照按批删除，确认清空后停止巡检', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const [job] = yield* db.use((d) =>
            d
              .insert(exportJobs)
              .values({
                ...moduleJobInput,
                stage: 'done',
                status: 'succeeded',
                completedAt: now,
                snapshotExpiresAt: now,
              })
              .returning({ id: exportJobs.id }),
          )
          yield* db.executeRows(
            sql`insert into export_records(job_id,ordinal,cells) select ${job!.id}::uuid,i,'[]' from generate_series(1,5001) i returning ordinal`,
          )
          assert.strictEqual(yield* cleanupExportSnapshotsRepo(now), true)
          assert.deepEqual(
            yield* db.use((d) =>
              d
                .select({ ordinal: exportRecords.ordinal })
                .from(exportRecords)
                .where(eq(exportRecords.jobId, job!.id)),
            ),
            [{ ordinal: 5001 }],
          )
          assert.strictEqual(yield* cleanupExportSnapshotsRepo(now), true)
          assert.strictEqual(yield* cleanupExportSnapshotsRepo(now), true)
          assert.strictEqual(yield* cleanupExportSnapshotsRepo(now), false)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  effectIt.effect('定时清理只删除超过保留期的终态任务并为对应产物入队', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const now = yield* currentInstant
          const db = yield* DbService
          const objectKey = 'objects/export-retention-fixture'
          const [artifact] = yield* db.use((d) =>
            d
              .insert(resources)
              .values({
                objectKey,
                ownerId: moduleJobInput.ownerId,
                originalName: '产物.csv',
                mimeType: 'text/csv',
                sizeBytes: 12,
                purpose: 'export_artifact',
                status: 'uploaded',
              })
              .returning({ id: resources.id }),
          )
          const old = now.subtract({ hours: 91 * 24 })
          const cutoff = now.subtract({ hours: 90 * 24 })
          const [expired, current, running] = yield* db.use((d) =>
            d
              .insert(exportJobs)
              .values([
                {
                  ...moduleJobInput,
                  stage: 'done',
                  status: 'failed',
                  completedAt: old,
                  resourceId: artifact!.id,
                },
                { ...moduleJobInput, stage: 'done', status: 'succeeded', completedAt: cutoff },
                { ...moduleJobInput, status: 'running', stage: 'publish' },
              ])
              .returning({ id: exportJobs.id }),
          )
          const abandoned = 'exports/scoped/' + expired!.id + '/' + randomUUID()
          yield* db.use((d) =>
            d
              .insert(exportAttempts)
              .values({ jobId: expired!.id, runId: 'lost', objectKey: abandoned }),
          )
          const [, , , task] = createTasks()
          assert.strictEqual(task.name, 'system.exports.cleanup-expired-jobs')
          assert.deepEqual(task.onCrons, ['30 3 * * *'])
          const context = {
            runId: 'retention-run',
            taskName: task.name,
            attempt: 1,
            traceId: 'retention-trace',
            signal: new AbortController().signal,
          }
          assert.deepEqual(yield* task.execute({}, context), { exportJobs: 1 })
          const remaining = yield* db.use((d) => d.select({ id: exportJobs.id }).from(exportJobs))
          assert.notIncludeDeepMembers(remaining, [expired])
          assert.includeDeepMembers(remaining, [current, running])

          const [retired] = yield* db.use((d) =>
            d.select().from(resources).where(eq(resources.id, artifact!.id)),
          )
          assert.deepEqual(retired?.deletedAt, now)
          const [queued] = yield* db.use((d) =>
            d.select().from(storageDeleteQueue).where(eq(storageDeleteQueue.objectKey, objectKey)),
          )
          assert.strictEqual(queued?.resourceId, artifact!.id)
          assert.strictEqual(queued?.reason, 'job_retention')
          const lost = yield* db.use((d) =>
            d.select().from(storageDeleteQueue).where(eq(storageDeleteQueue.objectKey, abandoned)),
          )
          assert.lengthOf(lost, 1)
          assert.include(lost[0]!, { reason: 'job_retention', resourceId: null })
          assert.deepEqual(yield* task.execute({}, context), { exportJobs: 0 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  effectIt.effect('以创建时间统计本期各桶与上期终态，窗口结束边界不计入', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const at = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms)
          const window = {
            previousStartMs: 1_000,
            currentStartMs: 3_000,
            endMs: 5_000,
            bucketMs: 1_000,
            bucketCount: 2,
          }
          yield* db.use((d) =>
            d.insert(exportJobs).values([
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'failed',
                completedAt: at(999),
                createdAt: at(999),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'succeeded',
                completedAt: at(1_000),
                createdAt: at(1_000),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'failed',
                completedAt: at(2_999),
                createdAt: at(2_999),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'succeeded',
                completedAt: at(3_000),
                createdAt: at(3_000),
              },
              { ...moduleJobInput, status: 'running', createdAt: at(3_999) },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'failed',
                completedAt: at(4_000),
                createdAt: at(4_000),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'failed',
                completedAt: at(4_999),
                createdAt: at(4_999),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'succeeded',
                completedAt: at(5_000),
                createdAt: at(5_000),
              },
            ]),
          )
          const rows = yield* moduleManifest.contributes.dashboardMetrics.asyncTasks(window)
          const source = 'export'
          assert.sameDeepMembers(
            [...rows],
            [
              { source, bucketIndex: -1, successCount: 1, failureCount: 1 },
              { source, bucketIndex: 0, successCount: 1, failureCount: 0 },
              { source, bucketIndex: 1, successCount: 0, failureCount: 2 },
            ],
          )
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )
})

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 多连接导出巡检', () => {
  effectIt.effect('巡检跳过加锁的旧尝试，批次名额留给下一个超时任务', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const ownerId = randomUUID()
      const locked = randomUUID()
      const next = randomUUID()
      const cutoff = Temporal.Instant.from('1971-01-01T00:00:00Z')
      yield* Effect.acquireUseRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(users).values({ id: ownerId, name: '巡检测试', username: ownerId }),
            )
            yield* db.use((d) =>
              d.insert(exportJobs).values(
                [locked, next].map((id, i) => ({
                  id,
                  ownerId,
                  jobType: 'users' as const,
                  status: 'running' as const,
                  protocolVersion: 1,
                  runId: id,
                  deadlineAt: cutoff.subtract({ seconds: 2 - i }),
                  updatedAt: cutoff.subtract({ seconds: 2 - i }),
                })),
              ),
            )
          }),
        ),
        () =>
          Effect.gen(function* () {
            const start = yield* Deferred.make<void>()
            const sweep = yield* Effect.forkChild(
              Deferred.await(start).pipe(
                Effect.andThen(
                  recoveryCandidatesRepo(cutoff, cutoff, 1, ['system.export.generate-file']),
                ),
              ),
            )
            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) =>
                  d.select().from(exportJobs).where(eq(exportJobs.id, locked)).for('update'),
                )
                yield* Deferred.succeed(start, undefined)
                assert.deepEqual(
                  (yield* Fiber.join(sweep)).map((job) => job.id),
                  [next],
                )
                const jobs = yield* db.use((d) =>
                  d.select().from(exportJobs).where(eq(exportJobs.ownerId, ownerId)),
                )
                assert.strictEqual(jobs.find((job) => job.id === locked)?.status, 'running')
                assert.strictEqual(jobs.find((job) => job.id === next)?.status, 'running')
              }),
            )
          }),
        () => db.use((d) => d.delete(users).where(eq(users.id, ownerId))).pipe(Effect.orDie),
      )
    }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!))),
  )
})
