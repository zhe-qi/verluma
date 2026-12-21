import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import process from 'node:process'
import { parseEnv as parseDotEnv } from 'node:util'

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { eq, inArray, sql } from 'drizzle-orm'
import { Context, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CsvService } from '#infra/csv'
import { DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { defineEffectTask, HatchetService } from '#infra/hatchet.layer'
import { StorageService } from '#infra/storage.layer'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { exportAttempts, exportJobs, resources, users } from '@verluma/db/schema'

import { claimExportJobAtomicRepo, finishFailedExportAttemptRepo } from './repo.ts'
import {
  cancelExportJob,
  createExportJob,
  EXPORT_FILE_TASK_DESC,
  reconcileStaleExportJobs,
} from './service.ts'
import { createTasks } from './tasks.ts'

const url = process.env['VERLUMA_TEST_TRANSFER_DATABASE_URL']
const token = process.env['VERLUMA_TEST_TRANSFER_HATCHET_TOKEN']
const endpoint = process.env['VERLUMA_TEST_TRANSFER_S3']
const mixed = process.env['VERLUMA_TEST_TRANSFER_MIXED'] === '1'

function percentiles(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b)
  return {
    p95: sorted[Math.ceil(samples.length * 0.95) - 1],
    p99: sorted[Math.ceil(samples.length * 0.99) - 1],
  }
}

// 仅限独立环境。随机命名空间、账号与存储桶，不改写既有样本。
it.skipIf(!url || !token || !endpoint)(
  '两台 Worker 共享 PG、Hatchet 和 S3，核验投递、接管、取消与发布',
  async () => {
    const owner = randomUUID()
    const prefix = 'bulk' + owner.replaceAll('-', '').slice(0, 10)
    vi.stubEnv('HATCHET_CLIENT_NAMESPACE', prefix)
    const env = parseEnv({
      ...parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8')),
      NODE_ENV: 'test',
      S3_ENDPOINT: endpoint,
      S3_BUCKET: prefix,
      S3_ACCESS_KEY_ID: 'xfer-test',
      S3_SECRET_ACCESS_KEY: 'temporary-test-only',
      S3_FORCE_PATH_STYLE: 'true',
      S3_REGION: 'us-east-1',
    })
    const s3 = new S3Client({
      endpoint,
      region: env.S3_REGION,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    })
    const actor: AuthenticatedUser = {
      id: owner,
      name: '独立导出测试',
      email: null,
      departmentId: null,
      isSuperAdmin: true,
      isDisabled: false,
      dataScope: 'ALL',
      visibleDepartmentIds: [],
      roles: [],
    }
    const makeRuntime = () => {
      const dbLayer = DbService.layerPostgres(url!)
      return ManagedRuntime.make(
        Layer.mergeAll(
          dbLayer,
          CsvService.layer,
          StorageService.layerS3(env),
          HatchetService.layerLive({ token: token! }),
          AuthzService.layer,
          Layer.succeed(CurrentActor, actor),
          Layer.succeed(CurrentRequestContext, {
            user: actor,
            traceId: prefix,
            authMode: 'cookie',
            ipAddress: '127.0.0.1',
            sessionId: prefix,
            userAgent: 'vitest',
          }),
          SseHubService.layer({ subscribeBroadcast: false }),
          AuditService.layerLive.pipe(Layer.provide(dbLayer)),
        ),
      )
    }
    const primary = makeRuntime()
    const secondary = makeRuntime()
    const scopes = [Scope.makeUnsafe('sequential'), Scope.makeUnsafe('sequential')]
    try {
      await s3.send(new CreateBucketCommand({ Bucket: prefix }))
      const context = await primary.context()
      const db = Context.get(context, DbService)
      const engine = Context.get(context, HatchetService)
      const storage = Context.get(context, StorageService)
      const rows = Number(process.env['VERLUMA_TEST_TRANSFER_ROWS'] ?? 513)
      expect([513, 100000, 1000000]).toContain(rows)
      await primary.runPromise(
        db.use((d) =>
          d
            .insert(users)
            .values({ id: owner, name: '独立导出测试', username: prefix, isSuperAdmin: true }),
        ),
      )
      await primary.runPromise(
        db.executeRows(
          sql`insert into dict_types(code,name) select ${prefix}::text||n::text,'批次样本' from generate_series(1,${rows}::int) n`,
        ),
      )
      const state = async (id: string) =>
        (
          await primary.runPromise(
            db.use((d) => d.select().from(exportJobs).where(eq(exportJobs.id, id))),
          )
        )[0]!
      const untilPublished = async (id: string) => {
        await expect
          .poll(async () => ['succeeded', 'failed'].includes((await state(id)).status), {
            timeout: 300000,
            interval: 200,
          })
          .toBe(true)
        const current = await state(id)
        expect(current.status).toBe('succeeded')
        expect(current.rowCount).toBe(rows)
        const files = await primary.runPromise(
          db.use((d) => d.select().from(resources).where(eq(resources.id, current.resourceId!))),
        )
        expect(files).toHaveLength(1)
        const file = files[0]!
        const hash = createHash('sha256')
        const checksum = await primary.runPromise(
          storage.downloadTo({
            ...file,
            maxBytes: 128 * 1024 * 1024,
            write: async (chunk) => {
              hash.update(chunk)
            },
          }),
        )
        expect(checksum).toBe(file.checksumSha256)
        expect(hash.digest('hex')).toBe(checksum)
        process.stdout.write(
          JSON.stringify({
            format: current.format,
            bytes: file.sizeBytes,
            checksum,
            attempts: current.attempts,
          }) + '\n',
        )
        await expect
          .poll(() => primary.runPromise(engine.runState(current.runId!)), { timeout: 15000 })
          .toBe('finished')
        return current
      }
      const task = createTasks()[0]
      const ordinaryTimes: number[] = []
      const probe = defineEffectTask({
        name: 'test.transfer-probe',
        inputSchema: z.strictObject({ sentAt: z.number() }),
        retries: 0,
        run: ({ sentAt }) =>
          Effect.gen(function* () {
            const connection = yield* DbService
            yield* connection.executeRows(sql`select 1`)
            ordinaryTimes.push(performance.now() - sentAt)
            return { ok: true }
          }),
      })
      // 两个独立连接池、两个 SDK Worker。故障窗口插在真实上传完成与登记之间。
      let hold = false
      const staged = Promise.withResolvers<string>()
      const resume = Promise.withResolvers<void>()
      const start = async (runtime: typeof primary, index: number) => {
        const ctx = await runtime.context()
        const workerStorage = Context.get(ctx, StorageService)
        const workerEngine = Context.get(ctx, HatchetService)
        await runtime.runPromise(
          Scope.provide(
            workerEngine.startWorker({
              workerName: prefix + '-' + index,
              slots: 4,
              runtime,
              wideEventSink: { emit: () => Effect.void },
              tasks: [
                ...(mixed ? [probe] : []),
                {
                  ...task,
                  execute: (input, request) =>
                    task.execute(input, request).pipe(
                      Effect.provideService(StorageService, {
                        ...workerStorage,
                        stage: (req) =>
                          workerStorage.stage(req).pipe(
                            Effect.tap((file) =>
                              Effect.promise(async () => {
                                if (hold) {
                                  staged.resolve(file.objectKey)
                                  await resume.promise
                                }
                              }),
                            ),
                          ),
                      }),
                    ),
                },
              ],
            }),
            scopes[index]!,
          ),
        )
      }
      await start(primary, 0)
      await start(secondary, 1)
      const create = (format: 'csv' | 'xlsx') =>
        createExportJob({ jobType: 'dicts', format, filters: { keyword: prefix } })
      const measureMixedTransfers = async () => {
        // 只在小样本上执行整条混合负载链，避免误将百万行数据复制百次。
        expect(rows).toBe(513)
        expect(task.slotCost).toBe(4)
        const pools = [db, Context.get(await secondary.context(), DbService)].map(
          (service) => service.poolStats!,
        )
        const loop = monitorEventLoopDelay({ resolution: 10 })
        let peakUsed = 0,
          peakPending = 0,
          peakRss = 0,
          samples = 0
        const sample = () => {
          for (const pool of pools) {
            const stats = Effect.runSync(pool)
            peakUsed = Math.max(peakUsed, stats.used)
            peakPending = Math.max(peakPending, stats.pending)
          }
          peakRss = Math.max(peakRss, process.memoryUsage.rss())
          samples++
        }
        const interval = setInterval(sample, 20)
        loop.enable()
        const started = performance.now()
        try {
          const jobs = await primary.runPromise(
            Effect.forEach(
              Array.from({ length: 100 }, (_, i) => i),
              (i) =>
                Effect.gen(function* () {
                  const job = yield* create(i % 2 ? 'csv' : 'xlsx')
                  if (i % 5 === 0) {
                    yield* engine.runNoWait(probe, { sentAt: performance.now() })
                  }
                  return job.id
                }),
              { concurrency: 4 },
            ),
          )
          const results = () =>
            primary.runPromise(
              db.use((d) =>
                d
                  .select({
                    status: exportJobs.status,
                    format: exportJobs.format,
                    created: exportJobs.createdAt,
                    claimed: exportAttempts.createdAt,
                    done: exportJobs.completedAt,
                    rows: exportJobs.rowCount,
                    resourceId: exportJobs.resourceId,
                    attempts: exportJobs.attempts,
                  })
                  .from(exportJobs)
                  .innerJoin(exportAttempts, eq(exportAttempts.jobId, exportJobs.id))
                  .where(inArray(exportJobs.id, jobs)),
              ),
            )
          await expect
            .poll(async () => (await results()).filter((r) => r.done).length, {
              timeout: 180000,
              interval: 250,
            })
            .toBe(100)
          await expect.poll(() => ordinaryTimes.length, { timeout: 15000 }).toBe(20)
          const records = await results()
          expect(records).toHaveLength(100)
          expect(
            records.every(
              (row) =>
                row.status === 'succeeded' &&
                row.rows === rows &&
                row.attempts === 1 &&
                row.resourceId,
            ),
          ).toBe(true)
          expect(new Set(records.map((row) => row.resourceId)).size).toBe(100)
          const durationMs = performance.now() - started
          const latency = (format: string) => {
            const group = records.filter((row) => row.format === format)
            expect(group).toHaveLength(50)
            return {
              queue: percentiles(
                group.map((r) => r.claimed.epochMilliseconds - r.created.epochMilliseconds),
              ),
              total: percentiles(
                group.map((r) => r.done!.epochMilliseconds - r.created.epochMilliseconds),
              ),
            }
          }
          process.stdout.write(
            JSON.stringify({
              durationMs,
              csv: latency('csv'),
              xlsx: latency('xlsx'),
              ordinary: percentiles(ordinaryTimes),
              loopP99Ms: loop.percentile(99) / 1e6,
              peakUsed,
              peakPending,
              peakRss,
              samples,
              finalPools: pools.map((pool) => Effect.runSync(pool)),
            }) + '\n',
          )
        } finally {
          loop.disable()
          clearInterval(interval)
        }
      }
      if (mixed) {
        await measureMixedTransfers()
        return
      }
      const started = performance.now()
      const first = await primary.runPromise(create('csv'))
      await secondary.runPromise(
        engine.runNoWait(EXPORT_FILE_TASK_DESC, { exportJobId: first.id, protocolVersion: 1 }),
      )
      const finished = await untilPublished(first.id)
      expect(finished.attempts).toBe(1)
      const csvTime = performance.now() - started
      const standby = await primary.runPromise(
        create('xlsx').pipe(
          Effect.provideService(HatchetService, { ...engine, outboxDeliveryEnabled: false }),
        ),
      )
      const old = await primary.runPromise(claimExportJobAtomicRepo(standby.id, finished.runId!))
      expect(old).not.toBeNull()
      // 模拟投递已经确认、原执行者退出且没有留下响应。
      await primary.runPromise(
        db.executeRows(
          sql`update outbox_events set delivered_at=now() where subject_id=${standby.id}::uuid`,
        ),
      )
      await primary.runPromise(
        db.executeRows(
          sql`update export_jobs set updated_at=now()-interval '1 hour' where id=${standby.id}::uuid`,
        ),
      )
      const takeover = performance.now()
      const result = await secondary.runPromise(reconcileStaleExportJobs())
      expect(result.redispatchedCount).toBeGreaterThanOrEqual(1)
      expect(
        await primary.runPromise(
          finishFailedExportAttemptRepo(standby.id, old!.attemptId, {
            status: 'failed',
            errorMessage: '迟到',
          }),
        ),
      ).toBe(false)
      const published = await untilPublished(standby.id)
      expect(published.attempts).toBe(2)
      expect(published.attemptId).not.toBe(old!.attemptId)
      process.stdout.write(
        JSON.stringify({
          rows,
          csvMs: Math.round(csvTime),
          xlsxMs: Math.round(performance.now() - takeover),
        }) + '\n',
      )
      hold = true
      const cancelling = await secondary.runPromise(
        createExportJob({
          jobType: 'dicts',
          format: 'csv',
          filters: { keyword: prefix + '-empty' },
        }),
      )
      const key = await staged.promise
      try {
        const running = await state(cancelling.id)
        expect(await primary.runPromise(engine.runState(running.runId!))).toBe('active')
        expect((await primary.runPromise(cancelExportJob(cancelling.id))).stage).toBe('cancelled')
        expect((await secondary.runPromise(cancelExportJob(cancelling.id))).stage).toBe('cancelled')
      } finally {
        resume.resolve()
      }
      await expect
        .poll(() => primary.runPromise(storage.headObject(key)), { timeout: 25000, interval: 200 })
        .toBeNull()
      expect((await state(cancelling.id)).resourceId).toBeNull()
    } finally {
      await Promise.all(scopes.map((scope) => Effect.runPromise(Scope.close(scope, Exit.void))))
      await Promise.all([primary.dispose(), secondary.dispose()])
      s3.destroy()
      vi.unstubAllEnvs()
    }
  },
  660000,
)
