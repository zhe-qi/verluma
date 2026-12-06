import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { assert, it as effectIt } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { init } from 'excelize-wasm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuditService, type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import { StorageService } from '#infra/storage.layer'
import { appError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { exportJobs, resources, roles, users, watermarkRecords } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { lookupWatermark } from '../watermarks/service.ts'
import {
  claimExportJobAtomicRepo,
  finishFailedExportAttemptRepo,
  failStuckRunningExportJobsRepo,
} from './repo.ts'
import { createExportJob, executeExportCsvJob, presignExportDownload } from './service.ts'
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
      AuditService.layerStub(audits),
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
                      yield* finishFailedExportAttemptRepo(job.id, first!.updatedAt, {
                        status: 'pending',
                      }).pipe(Effect.provideService(DbService, db)),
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
          assert.isFalse(
            yield* finishFailedExportAttemptRepo(job.id, first!.updatedAt, {
              status: 'failed',
              errorMessage: '旧 Worker 结束',
            }),
          )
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
                task.execute({ exportJobId: job.id }, ctx).pipe(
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
        const exit = yield* Effect.exit(
          task.execute(
            { exportJobId: job.id },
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

  it('XLSX 导出写入追踪码页眉与自定义属性，并可凭 traceCode / fileSha256 反查导出者', async () => {
    const audits: AuditLogInput[] = []
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()
    let artifact: {
      readonly traceCode: string
      readonly jobId: string
      readonly body: Uint8Array
    } | null = null

    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const storage = yield* StorageService
            const job = yield* createExportJob({ jobType: 'dicts', format: 'xlsx', filters: {} })
            // 创建即签发追踪码，`export:create` 审计快照与返回 DTO 携带同一追踪码
            expect(job.traceCode).toMatch(/^WM-/u)
            expect(job.watermarkRecordId).not.toBeNull()

            const result = yield* executeExportCsvJob(job.id)
            expect(result.outcome).toBe('succeeded')

            const [row] = yield* db.use((d) =>
              d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
            )
            expect(row?.traceCode).toBe(job.traceCode)
            expect(row?.watermarkRecordId).toBe(job.watermarkRecordId)
            expect(row?.resourceId).not.toBeNull()

            const [resource] = yield* db.use((d) =>
              d.select().from(resources).where(eq(resources.id, row!.resourceId!)),
            )
            expect(resource?.mimeType).toBe(
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            )

            // 完成事务内回填水印记录的导出文件指纹
            const [watermarkRow] = yield* db.use((d) =>
              d
                .select()
                .from(watermarkRecords)
                .where(eq(watermarkRecords.id, job.watermarkRecordId!)),
            )
            expect(watermarkRow?.scene).toBe('export')
            const checksumSha256 = watermarkRow!.fileSha256!
            expect(checksumSha256).toMatch(/^[0-9a-f]{64}$/u)

            const uploaded = yield* storage.getObject(resource!.objectKey)
            expect(uploaded).not.toBeNull()
            // 落盘指纹必须与实际上传字节一致，否则 fileSha256 反查失效
            expect(createHash('sha256').update(uploaded!).digest('hex')).toBe(checksumSha256)

            // 凭追踪码与文件指纹均可反查到导出者与导出任务
            const byTraceCode = yield* lookupWatermark({ traceCode: job.traceCode! })
            expect(byTraceCode.exportJobId).toBe(job.id)
            expect(byTraceCode.userId).toBe(adminActor.id)
            expect(byTraceCode.fileSha256).toBe(checksumSha256)
            const byFileSha256 = yield* lookupWatermark({ fileSha256: checksumSha256 })
            expect(byFileSha256.traceCode).toBe(job.traceCode)
            expect(byFileSha256.exportJobId).toBe(job.id)

            // `export:complete` 审计显式记录导出者、追踪码与文件指纹
            const completion = audits.find((entry) => entry.action === 'export:complete')
            expect(completion?.resourceType).toBe('export_job')
            expect(completion?.resourceId).toBe(job.id)
            expect(completion?.afterSnapshot).toMatchObject({
              jobId: job.id,
              ownerId: adminActor.id,
              jobType: 'dicts',
              format: 'xlsx',
              resourceId: resource!.id,
              traceCode: job.traceCode,
              checksumSha256,
              rowCount: row?.rowCount,
            })

            artifact = { traceCode: job.traceCode!, jobId: job.id, body: uploaded! }
          }),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse, audits))) as Effect.Effect<
        void,
        never,
        never
      >,
    )

    expect(artifact).not.toBeNull()
    const excelize = await init(
      fileURLToPath(import.meta.resolve('excelize-wasm/excelize.wasm.gz')),
    )
    const file = excelize.OpenReader(artifact!.body)
    const { opts } = file.GetHeaderFooter('dicts')
    expect(opts.OddHeader).toContain(artifact!.traceCode)
    expect(opts.OddFooter).toContain(artifact!.traceCode)
    expect(opts.EvenHeader).toContain(artifact!.traceCode)
    const { props } = file.GetCustomProps()
    const customProps = Object.fromEntries(props.map((prop) => [prop.Name, prop.Value]))
    expect(customProps.VerlumaTraceCode).toBe(artifact!.traceCode)
    expect(customProps.VerlumaJobId).toBe(artifact!.jobId)
    expect(customProps.VerlumaJobType).toBe('dicts')
  })

  it('水印功能上线前的历史任务在执行时兜底补签，仍可凭追踪码溯源', async () => {
    const audits: AuditLogInput[] = []
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness()

    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const job = yield* createExportJob({ jobType: 'dicts', format: 'csv', filters: {} })
            // 模拟历史遗留任务：抹掉创建时签发的水印关联字段
            yield* db.use((d) =>
              d
                .update(exportJobs)
                .set({ watermarkRecordId: null, traceCode: null })
                .where(eq(exportJobs.id, job.id)),
            )

            const result = yield* executeExportCsvJob(job.id)
            expect(result.outcome).toBe('succeeded')

            const [row] = yield* db.use((d) =>
              d.select().from(exportJobs).where(eq(exportJobs.id, job.id)),
            )
            expect(row?.traceCode).not.toBeNull()
            expect(row?.traceCode).not.toBe(job.traceCode)
            expect(row?.watermarkRecordId).not.toBeNull()

            const byTraceCode = yield* lookupWatermark({ traceCode: row!.traceCode! })
            expect(byTraceCode.exportJobId).toBe(job.id)
            expect(byTraceCode.userId).toBe(adminActor.id)
            expect(byTraceCode.fileSha256).toMatch(/^[0-9a-f]{64}$/u)

            const completion = audits.find((entry) => entry.action === 'export:complete')
            expect(completion?.afterSnapshot).toMatchObject({ traceCode: row!.traceCode })
          }),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse, audits))) as Effect.Effect<
        void,
        never,
        never
      >,
    )
  })

  it('CSV 导出保持表头与数据列纯净，同样可凭 traceCode / fileSha256 反查溯源', async () => {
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
            expect(job.traceCode).toMatch(/^WM-/u)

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
            expect(text).not.toContain(job.traceCode!)

            const checksumSha256 = createHash('sha256').update(body!).digest('hex')
            const [watermarkRow] = yield* db.use((d) =>
              d
                .select()
                .from(watermarkRecords)
                .where(eq(watermarkRecords.id, job.watermarkRecordId!)),
            )
            expect(watermarkRow?.fileSha256).toBe(checksumSha256)

            const byTraceCode = yield* lookupWatermark({ traceCode: job.traceCode! })
            expect(byTraceCode.exportJobId).toBe(job.id)
            expect(byTraceCode.fileSha256).toBe(checksumSha256)
            const byFileSha256 = yield* lookupWatermark({ fileSha256: checksumSha256 })
            expect(byFileSha256.exportJobId).toBe(job.id)
            expect(byFileSha256.userId).toBe(adminActor.id)

            const completion = audits.find((entry) => entry.action === 'export:complete')
            expect(completion?.afterSnapshot).toMatchObject({
              jobId: job.id,
              ownerId: adminActor.id,
              jobType: 'dicts',
              format: 'csv',
              resourceId: resource!.id,
              traceCode: job.traceCode,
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
})
