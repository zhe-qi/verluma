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
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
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
  exportJobs,
  outboxEvents,
  resources,
  roles,
  storageDeleteQueue,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { parseSpreadsheetBuffer } from '../../infra/spreadsheet.ts'
import { moduleManifest } from './module.ts'
import {
  claimExportJobAtomicRepo,
  completeExportJobWithResourceRepo,
  getFullUserExportSnapshotRepo,
  loadExportDatasetRepo,
  finishFailedExportAttemptRepo,
  failStuckRunningExportJobsRepo,
} from './repo.ts'
import {
  createExportJob,
  executeExportCsvJob,
  getA2aExportJob,
  listA2aExportJobs,
  presignExportDownload,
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
  dataScope: 'ALL',
  visibleDepartmentIds: [],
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
  ownerId: SEED_IDS.userSuperAdmin,
  jobType: 'dicts' as const,
}

describe('exports 服务失败路径回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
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
              filters: { keyword: '字典' },
            },
            { ownerId: adminActor.id, jobType: 'dicts', source: 'a2a', filters: null },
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
          yield* executeExportCsvJob(completed.id)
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

          const execute = yield* Effect.exit(executeExportCsvJob(pending.id))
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

  effectIt.effect('全量导出审批摘要与旧版算法一致，包含同时间排序、空集和上限加一', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.executeRows(sql`update "user" set created_at = '2026-01-01T00:00:00Z'`)
          const compare = Effect.gen(function* () {
            const previous = yield* db.executeRows<{ digest: string; username: string }>(sql`
          select username, encode(sha256(convert_to(jsonb_build_array(
            id, name, email, username, status, extract(epoch from created_at), extract(epoch from updated_at)
          )::text, 'UTF8')), 'hex') as digest
          from "user" where deleted_at is null order by created_at desc, id asc limit 5001
        `)
            const businessVersion =
              'users-csv-v1:' +
              createHash('sha256')
                .update(previous.map((r) => r.digest).join(''))
                .digest('hex')
            const snapshot = yield* getFullUserExportSnapshotRepo()
            assert.deepStrictEqual(snapshot, { rowCount: previous.length, businessVersion })
            const dataset = yield* loadExportDatasetRepo(
              { kind: 'users', filter: {} },
              { kind: 'ALL' },
              true,
            )
            assert.strictEqual(dataset.kind, 'users')
            if (dataset.kind === 'users') {
              assert.strictEqual(dataset.businessVersion, businessVersion)
              assert.deepStrictEqual(
                dataset.rows.map((r) => r.username),
                previous.map((r) => r.username),
              )
            }
          })
          yield* compare
          yield* db.executeRows(sql`update "user" set deleted_at = now()`)
          yield* compare
          yield* db.executeRows(sql`insert into "user" (name, username)
        select '用户', 'bulk_' || n from generate_series(1, 5002) n`)
          assert.strictEqual((yield* getFullUserExportSnapshotRepo()).rowCount, 5001)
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
          const first = yield* claimExportJobAtomicRepo(job.id)
          assert.isNotNull(first)
          assert.strictEqual(first!.updatedAt.epochNanoseconds % 1_000_000n, 0n)
          const cutoff = first!.updatedAt.add({ milliseconds: 100 })

          yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 1000)
          assert.isTrue(
            yield* finishFailedExportAttemptRepo(job.id, first!.updatedAt, { status: 'pending' }),
          )
          const second = yield* claimExportJobAtomicRepo(job.id)
          assert.isNotNull(second)
          assert.strictEqual(Temporal.Instant.compare(second!.updatedAt, first!.updatedAt), 1)
          assert.strictEqual(Temporal.Instant.compare(second!.updatedAt, cutoff), -1)
          assert.strictEqual(
            yield* failStuckRunningExportJobsRepo(second!.updatedAt, '超时', 10),
            0,
          )
          assert.isFalse(
            yield* finishFailedExportAttemptRepo(job.id, first!.updatedAt, {
              status: 'failed',
              errorMessage: '旧 Worker 结束',
            }),
          )
          const objectKey = 'exports/stale-attempt.csv'
          const stale = yield* Effect.flip(
            db.withTransaction(
              completeExportJobWithResourceRepo({
                jobId: job.id,
                claimedAt: first!.updatedAt,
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
          assert.strictEqual(yield* failStuckRunningExportJobsRepo(cutoff, '超时', 10), 1)
          assert.strictEqual(yield* failStuckRunningExportJobsRepo(cutoff, '超时', 10), 0)
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('第 5001 条匹配结果令任务显式失败，不产出截断文件', () =>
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
          const exit = yield* Effect.exit(executeExportCsvJob(job.id))
          assert.deepInclude(squashFailure(exit), { code: 'UNPROCESSABLE_ENTITY' })
          const [row] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
          )
          assert.strictEqual(row?.status, 'failed')
          assert.isNull(row?.resourceId)
          assert.include(row.errorMessage, '超过 5000 行')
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
                          putObject: () => appError('INTERNAL_SERVER_ERROR'),
                        },
                  ),
                ),
              )
              const [row] = yield* db.use((d) =>
                d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
              )
              assert.strictEqual(Exit.isSuccess(result), success)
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

  effectIt.effect('上传已写入对象时中断导出，清理文件并即时结束任务，重复投递不再执行', () => {
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()
    return Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const [job] = yield* db.use((d) =>
        d.insert(exportJobs).values(moduleJobInput).returning({ id: exportJobs.id }),
      )
      const uploaded = yield* Deferred.make<string>()
      const release = yield* Deferred.make<void>()
      const worker = yield* Effect.forkChild(
        executeExportCsvJob(job!.id, true).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            putObject: (input) =>
              storage.putObject(input).pipe(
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
      assert.strictEqual((yield* executeExportCsvJob(job!.id)).outcome, 'skipped')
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
              const exit = yield* executeExportCsvJob(job.id).pipe(
                Effect.provideService(StorageService, { ...storage, deleteObject }),
                Effect.provideService(InboxService, {
                  deliver: (input) =>
                    input.meta?.['status'] === 'succeeded' ? error : inbox.deliver(input),
                }),
                Effect.exit,
              )
              assert.strictEqual(squashFailure(exit), error)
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

  it('终态提交后 SSE 中断时不再补发失败站内信与 export.failed', async () => {
    const { inbox, sse } = await runScenario({ failEvents: ['export.completed'] }, () =>
      Effect.gen(function* () {
        const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        const exit = yield* Effect.exit(executeExportCsvJob(job.id))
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

            const result = yield* executeExportCsvJob(job.id)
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
            const parsed = yield* Effect.promise(() =>
              parseSpreadsheetBuffer({ buffer: uploaded!, filename: 'export.xlsx' }),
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

            const result = yield* executeExportCsvJob(job.id)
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
                { ...moduleJobInput, status: 'failed', completedAt: old, resourceId: artifact!.id },
                { ...moduleJobInput, status: 'succeeded', completedAt: cutoff },
                { ...moduleJobInput, status: 'running', completedAt: old },
              ])
              .returning({ id: exportJobs.id }),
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
              { ...moduleJobInput, status: 'failed', createdAt: at(999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(1_000) },
              { ...moduleJobInput, status: 'failed', createdAt: at(2_999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(3_000) },
              { ...moduleJobInput, status: 'running', createdAt: at(3_999) },
              { ...moduleJobInput, status: 'failed', createdAt: at(4_000) },
              { ...moduleJobInput, status: 'failed', createdAt: at(4_999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(5_000) },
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
                Effect.andThen(failStuckRunningExportJobsRepo(cutoff, '超时', 1)),
              ),
            )
            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) =>
                  d.select().from(exportJobs).where(eq(exportJobs.id, locked)).for('update'),
                )
                yield* Deferred.succeed(start, undefined)
                assert.strictEqual(yield* Fiber.join(sweep), 1)
                const jobs = yield* db.use((d) =>
                  d.select().from(exportJobs).where(eq(exportJobs.ownerId, ownerId)),
                )
                assert.strictEqual(jobs.find((job) => job.id === locked)?.status, 'running')
                assert.strictEqual(jobs.find((job) => job.id === next)?.status, 'failed')
              }),
            )
          }),
        () => db.use((d) => d.delete(users).where(eq(users.id, ownerId))).pipe(Effect.orDie),
      )
    }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!))),
  )
})
