import { assert, it as effectIt } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import { StorageService } from '#infra/storage.layer'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { exportJobs, roles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import {
  claimExportJobAtomicRepo,
  failExportJobRepo,
  failStuckRunningExportJobsRepo,
} from './repo.ts'
import { createExportJob, executeExportCsvJob, presignExportDownload } from './service.ts'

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
      publishNotice: () => Effect.void,
      disconnectUser: () => Effect.void,
      disconnectSession: () => Effect.void,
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

describe('exports 服务失败路径回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function buildTestLayer(inbox: DeliveredUserNotification[], sse: SseHarness) {
    return Layer.mergeAll(
      harness.dbLayer,
      AuditService.layerStub(),
      AuthzService.layer,
      StorageService.layerStub(),
      InboxService.layerStub(inbox),
      HatchetService.layerStub(),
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

  effectIt.effect('worker 拒绝已撤销 export:create 的任务，已生成文件也复核当前范围', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const completed = yield* createExportJob({ jobType: 'users', format: 'csv', filters: {} })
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
          assert.deepInclude(squashFailure(execute), { code: 'FORBIDDEN' })
          const sign = yield* Effect.exit(presignExportDownload(completed.id))
          assert.deepInclude(squashFailure(sign), { code: 'DATA_SCOPE_DENIED' })
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('巡检筛选后即使时钟回拨且新尝试仍早于扫描阈值，也不能回写新尝试', () =>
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

          let scanned = false
          const raceDb = DbService.of({
            ...db,
            use: (run) =>
              db.use(run).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (scanned) {
                      return
                    }
                    scanned = true
                    yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 1000)
                    assert.isTrue(
                      yield* failExportJobRepo(job.id, first!.updatedAt, '首次执行失败').pipe(
                        Effect.provideService(DbService, db),
                      ),
                    )
                    const second = yield* claimExportJobAtomicRepo(job.id).pipe(
                      Effect.provideService(DbService, db),
                    )
                    assert.isNotNull(second)
                    assert.strictEqual(
                      Temporal.Instant.compare(second!.updatedAt, first!.updatedAt),
                      1,
                    )
                    assert.strictEqual(Temporal.Instant.compare(second!.updatedAt, cutoff), -1)
                  }),
                ),
              ),
          })
          const swept = yield* failStuckRunningExportJobsRepo(cutoff, '超时', 10).pipe(
            Effect.provideService(DbService, raceDb),
          )
          assert.isEmpty(swept)
          assert.isFalse(yield* failExportJobRepo(job.id, first!.updatedAt, '旧 Worker 结束'))
          const [current] = yield* db.use((d) =>
            d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
          )
          assert.strictEqual(current?.status, 'running')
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

  it('正常失败跃迁（running -> failed）时发送失败站内信与 export.failed', async () => {
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
        const db = yield* DbService
        // 发起后停用主体，使 Worker 在权限复核阶段失败，触发 running -> failed 真实跃迁
        yield* db.use((d) =>
          d.update(users).set({ status: 'disabled' }).where(eq(users.id, adminActor.id)),
        )

        const exit = yield* Effect.exit(executeExportCsvJob(job.id))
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
})
