import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connect, createServer, type Socket } from 'node:net'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { eq, sql } from 'drizzle-orm'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CsvService } from '#infra/csv'
import { DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { InboxService } from '#infra/inbox.layer'
import { StorageService } from '#infra/storage.layer'
import { deploymentBudget } from '#infra/transfer-policy'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { exportJobs, resources, users } from '@verluma/db/schema'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { collectStaleStorageObjects } from '../resources/tasks.ts'
import { cleanupExportSnapshotsRepo } from './repo.ts'
import {
  cancelExportJob,
  createExportJob,
  EXPORT_FILE_TASK_DESC,
  reconcileStaleExportJobs,
} from './service.ts'
import { createTasks } from './tasks.ts'

// 巡检会扫描整个库，必须与普通联调、日常开发及其他命名空间隔离。
async function faultRuntime(owner: string, prefix: string) {
  const url = process.env['VERLUMA_TEST_FAULT_DATABASE_URL']
  const token = process.env['VERLUMA_TEST_TRANSFER_HATCHET_TOKEN']
  const endpoint = process.env['VERLUMA_TEST_TRANSFER_S3']
  if (
    process.env['NODE_ENV'] !== 'test' ||
    !url ||
    new URL(url).pathname !== '/xferfault' ||
    !token ||
    !endpoint ||
    !prefix.startsWith('fault')
  ) {
    throw new Error('故障测试需要独立的 xferfault 数据库、Hatchet 和 S3')
  }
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
  const actor: AuthenticatedUser = {
    id: owner,
    name: '进程故障测试',
    email: null,
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    dataScope: 'ALL',
    visibleDepartmentIds: [],
    roles: [],
  }
  const db = DbService.layerPostgres(url)
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      db,
      HealthRegistry.layer,
      Layer.succeed(WideEventSink, { emit: () => Effect.void }),
      CsvService.layer,
      StorageService.layerS3(env),
      HatchetService.layerLive({ token }),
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
      AuditService.layerLive.pipe(Layer.provide(db)),
      InboxService.layerLive.pipe(Layer.provide(db)),
    ),
  )
  return { env, runtime }
}

// 只在真实 S3 上传完成后等待放行。收到 Hatchet 取消时由 Effect 解除阻塞。
function awaitRelease(objectKey: string) {
  return Effect.callback<void>((resume) => {
    const release = (message: unknown) => {
      if (message === objectKey) {
        process.off('message', release)
        resume(Effect.void)
      }
    }
    process.on('message', release)
    process.send?.(objectKey)
    return Effect.sync(() => process.off('message', release))
  })
}

if (import.meta.main && process.send) {
  const { bootstrapWorker } = await import('../../worker.ts')
  const { env, runtime } = await faultRuntime(
    process.argv[2]!,
    process.env['HATCHET_CLIENT_NAMESPACE']!,
  )
  const context = await runtime.context()
  const storage = Context.get(context, StorageService)
  const task = createTasks()[0]
  const code = await bootstrapWorker({
    worker: {
      env,
      acquireRuntime: () =>
        Effect.acquireRelease(Effect.succeed(runtime), (worker) =>
          Effect.promise(() => worker.dispose()),
        ),
      startWorker: (options) =>
        Context.get(context, HatchetService).startWorker({
          ...options,
          runtime,
          workerName: env.S3_BUCKET + '-' + process.pid,
          slots: 4,
          tasks: [
            {
              ...task,
              execute: (input, ctx) =>
                task.execute(input, ctx).pipe(
                  Effect.provideService(StorageService, {
                    ...storage,
                    stage: (req) =>
                      storage.stage(req).pipe(Effect.tap((file) => awaitRelease(file.objectKey))),
                  }),
                  Effect.ensuring(Effect.sync(() => process.send?.('ended:' + ctx.runId))),
                ),
            },
          ],
        }),
    },
    drainDelayMs: 0,
    onStage: (stage) => process.send?.(stage),
    onReady: () =>
      Effect.sync(() => {
        process.send?.('ready')
      }),
  })
  process.exitCode = code
  process.disconnect?.()
} else {
  const { expect, it, vi } = await import('vitest')
  const enabled =
    process.platform !== 'win32' &&
    process.env['VERLUMA_TEST_FAULT_DATABASE_URL'] &&
    process.env['VERLUMA_TEST_TRANSFER_HATCHET_TOKEN'] &&
    process.env['VERLUMA_TEST_TRANSFER_S3']

  // 每个进程独占一个本机 TCP 转发口，只能切断本测试进程与本机 Hatchet 的 gRPC 连接。
  async function grpcLink(port: number) {
    const sockets = new Set<Socket>()
    const server = createServer((client) => {
      sockets.add(client)
      const upstream = connect(port, '127.0.0.1')
      const dispose = () => {
        sockets.delete(client)
        upstream.destroy()
        client.destroy()
      }
      client.on('error', dispose).on('close', dispose).pipe(upstream)
      upstream.on('error', dispose).on('close', dispose).pipe(client)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('未取得本机 Hatchet 转发端口')
    }
    return {
      address: '127.0.0.1:' + address.port,
      disconnect() {
        if (server.listening) {
          server.close()
        }
        for (const socket of sockets) {
          socket.destroy()
        }
        return sockets.size
      },
    }
  }

  async function startProcess(owner: string, port?: number) {
    const link = port ? await grpcLink(port) : undefined
    const child = fork(
      resolveWorkspacePath('apps/api/src/features/exports/worker-fault.integration.test.ts'),
      [owner],
      {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) =>
              /^(NODE_ENV|PATH|TMPDIR|NO_PROXY|HATCHET_CLIENT_(NAMESPACE|TLS_STRATEGY|HOST_PORT|API_URL|LOG_LEVEL)|HATCHET_WORKER_SLOTS|VERLUMA_(TEST_(FAULT_DATABASE_URL|TRANSFER_(HATCHET_TOKEN|S3))|TRANSFER_BUDGET|CSV_ASSET_DIR)|EXCELIZE_BIN_PATH)$/.test(
                key,
              ),
            ),
          ),
          ...(link && { HATCHET_CLIENT_HOST_PORT: link.address }),
        },
      },
    )
    const messages = new Set<string>()
    child.on('message', (message) => {
      if (typeof message === 'string') {
        messages.add(message)
      }
    })
    const wait = (message: string) =>
      expect
        .poll(() => (messages.has(message) ? message : child.exitCode), {
          timeout: 60000,
          interval: 100,
        })
        .toBe(message)
    const exited = () =>
      expect.poll(() => child.signalCode ?? child.exitCode, { timeout: 25000 }).not.toBeNull()
    return { child, messages, wait, exited, link }
  }

  // 先迁移独立的 xferfault 空库，再设置 VERLUMA_TEST_FAULT_DATABASE_URL 和真实联调的 Hatchet、S3 变量。
  it.skipIf(!enabled).for([
    {
      mode: 'signals',
      label: '强杀、暂停、取消和滚动缩容时只发布一次',
      maxRuns: 2,
      timeoutMs: 240000,
    },
    { mode: 'timeout', label: '并发组限制生效，执行超时后回收对象', maxRuns: 1, timeoutMs: 10000 },
    {
      mode: 'network',
      label: '隔离一个进程的 gRPC 连接后由另一进程接管',
      maxRuns: 2,
      timeoutMs: 240000,
    },
  ])('两个独立 Worker，$label', { timeout: 420000 }, async ({ mode, maxRuns, timeoutMs }, test) => {
    const port =
      mode === 'network'
        ? Number(/^127\.0\.0\.1:(\d+)$/.exec(process.env['HATCHET_CLIENT_HOST_PORT'] ?? '')?.[1])
        : undefined
    if (mode === 'network' && !port) {
      test.skip('断网测试还需指定 HATCHET_CLIENT_HOST_PORT=127.0.0.1:端口')
    }
    const owner = randomUUID()
    const prefix = 'fault' + owner.slice(0, 8)
    vi.stubEnv('HATCHET_CLIENT_NAMESPACE', prefix)
    vi.stubEnv('HATCHET_WORKER_SLOTS', '4')
    vi.stubEnv(
      'VERLUMA_TRANSFER_BUDGET',
      JSON.stringify({
        ...deploymentBudget(),
        maxProcesses: 1,
        slotCost: 4,
        maxRuns,
        timeoutMs,
      }),
    )
    const { env, runtime } = await faultRuntime(owner, prefix)
    const s3 = new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      },
    })
    const workers: Awaited<ReturnType<typeof startProcess>>[] = []
    const start = async () => {
      const worker = await startProcess(owner, port)
      workers.push(worker)
      await worker.wait('ready')
      return worker
    }
    try {
      await s3.send(new CreateBucketCommand({ Bucket: prefix }))
      const context = await runtime.context()
      const db = Context.get(context, DbService)
      const engine = Context.get(context, HatchetService)
      const storage = Context.get(context, StorageService)
      await runtime.runPromise(
        db.use((d) =>
          d
            .insert(users)
            .values({ id: owner, name: '进程故障测试', username: prefix, isSuperAdmin: true }),
        ),
      )
      await runtime.runPromise(
        db.executeRows(sql`insert into dict_types(code,name) values(${prefix},'故障样本')`),
      )

      const state = async (id: string) =>
        (
          await runtime.runPromise(
            db.use((d) => d.select().from(exportJobs).where(eq(exportJobs.id, id))),
          )
        )[0]!
      const create = async (format: 'csv' | 'xlsx') =>
        (
          await runtime.runPromise(
            createExportJob({ jobType: 'dicts', format, filters: { keyword: prefix } }),
          )
        ).id
      const staged = async (id: string, attempts = 1) => {
        const keyOf = (attemptId: string | null) => 'exports/scoped/' + id + '/' + attemptId
        await expect
          .poll(
            async () => {
              const job = await state(id)
              return (
                job.attempts === attempts &&
                workers.some((w) => w.messages.has(keyOf(job.attemptId)))
              )
            },
            { timeout: 30000, interval: 100 },
          )
          .toBe(true)
        const job = await state(id)
        const key = keyOf(job.attemptId)
        const worker = workers.find((w) => w.messages.has(key))!
        expect(job).toMatchObject({
          status: 'running',
          stage: 'publish',
          resourceId: null,
          rowCount: 1,
        })
        expect(await runtime.runPromise(storage.headObject(key))).not.toBeNull()
        expect(await runtime.runPromise(engine.runState(job.runId!))).toBe('active')
        return { job, worker, key }
      }
      const finish = (run: string) =>
        expect
          .poll(() => runtime.runPromise(engine.runState(run)), {
            timeout: 150000,
            interval: 300,
          })
          .toBe('finished')
      const published = async (id: string, attempts: number) => {
        const job = await state(id)
        expect(job).toMatchObject({ attempts, status: 'succeeded', stage: 'done', rowCount: 1 })
        const [file] = await runtime.runPromise(
          db.use((d) => d.select().from(resources).where(eq(resources.id, job.resourceId!))),
        )
        expect(file!.objectKey).toBe('exports/scoped/' + id + '/' + job.attemptId)
        expect(
          await runtime.runPromise(
            storage.downloadTo({ ...file!, maxBytes: 1048576, write: async () => {} }),
          ),
        ).toBe(file!.checksumSha256)
        expect(
          await runtime.runPromise(
            db.executeRows(sql`
        select (select count(*)::int from resources where object_key like ${'exports/scoped/' + id + '/%'}) as files,
               (select count(*)::int from user_notifications where recipient_id=${owner}::uuid and meta->>'jobId'=${id}) as messages,
               (select count(*)::int from audit_logs where resource_id=${id} and action='export:complete') as completions
      `),
          ),
        ).toEqual([{ files: 1, messages: 1, completions: 1 }])
      }
      const recover = async (signal: 'SIGKILL' | 'SIGSTOP' | 'disconnect') => {
        const id = await create(signal === 'SIGKILL' ? 'csv' : 'xlsx')
        const original = await staged(id)
        const { worker, job } = original
        const duplicate = await runtime.runPromise(
          engine.runNoWait(EXPORT_FILE_TASK_DESC, { exportJobId: id, protocolVersion: 1 }),
        )
        await finish(duplicate.runId)
        expect((await state(id)).attempts).toBe(1)
        expect(
          (await runtime.runPromise(reconcileStaleExportJobs({ pendingStaleMs: 0 })))
            .redispatchedCount,
        ).toBe(0)
        const started = performance.now()
        if (signal === 'disconnect') {
          expect(worker.link!.disconnect()).toBeGreaterThan(0)
        } else {
          expect(worker.child.kill(signal)).toBe(true)
          if (signal === 'SIGKILL') {
            await worker.exited()
            expect(worker.child.signalCode).toBe(signal)
          }
        }
        await finish(job.runId!)
        expect(
          (await runtime.runPromise(reconcileStaleExportJobs({ pendingStaleMs: 0 })))
            .redispatchedCount,
        ).toBe(1)
        const replacement = await staged(id, 2)
        expect(replacement.worker.child.pid).not.toBe(worker.child.pid)
        expect(replacement.key).not.toBe(original.key)
        expect(replacement.job.snapshotDigest).toBe(job.snapshotDigest)
        replacement.worker.child.send(replacement.key)
        await finish(replacement.job.runId!)
        if (signal !== 'SIGKILL') {
          worker.child.send(original.key)
          if (signal === 'SIGSTOP') {
            expect(worker.child.kill('SIGCONT')).toBe(true)
          }
          await worker.wait('ended:' + job.runId)
        }
        // 只向清理器传入保留期后的时间，不修改原任务、调度记录或系统时钟。
        await runtime.runPromise(cleanupExportSnapshotsRepo(job.deadlineAt!.add({ hours: 2 })))
        await runtime.runPromise(collectStaleStorageObjects())
        expect(await runtime.runPromise(storage.headObject(original.key))).toBeNull()
        await published(id, 2)
        process.stdout.write(
          JSON.stringify({ signal, recoveryMs: Math.round(performance.now() - started) }) + '\n',
        )
      }
      await Promise.all([start(), start()])
      if (mode === 'network') {
        await recover('disconnect')
        return
      }
      if (mode === 'timeout') {
        const blocked = await staged(await create('csv'))
        const queued = await create('xlsx')
        await delay(2000)
        expect(await state(queued)).toMatchObject({ status: 'pending', attempts: 0 })
        expect((await runtime.runPromise(cancelExportJob(queued))).stage).toBe('cancelled')
        await finish(blocked.job.runId!)
        await blocked.worker.wait('ended:' + blocked.job.runId)
        expect(await state(blocked.job.id)).toMatchObject({ status: 'failed', resourceId: null })
        expect(await runtime.runPromise(storage.headObject(blocked.key))).toBeNull()
        return
      }
      await recover('SIGKILL')
      await start()
      await recover('SIGSTOP')
      const cancelled = await staged(await create('csv'))
      expect((await runtime.runPromise(cancelExportJob(cancelled.job.id))).stage).toBe('cancelled')
      expect((await runtime.runPromise(cancelExportJob(cancelled.job.id))).stage).toBe('cancelled')
      await cancelled.worker.wait('ended:' + cancelled.job.runId)
      expect(await runtime.runPromise(storage.headObject(cancelled.key))).toBeNull()
      expect((await state(cancelled.job.id)).resourceId).toBeNull()

      const draining = await staged(await create('xlsx'))
      expect(draining.worker.child.kill('SIGTERM')).toBe(true)
      await draining.worker.wait('releasing')
      draining.worker.child.send(draining.key)
      await draining.worker.exited()
      expect(draining.worker.child.exitCode).toBe(0)
      await published(draining.job.id, 1)
      const remaining = await staged(await create('csv'))
      expect(remaining.worker.child.pid).not.toBe(draining.worker.child.pid)
      remaining.worker.child.send(remaining.key)
      await finish(remaining.job.runId!)
      await published(remaining.job.id, 1)
    } finally {
      await Promise.all(
        workers.map(async (worker) => {
          worker.link?.disconnect()
          if (worker.child.exitCode === null && worker.child.signalCode === null) {
            worker.child.kill('SIGKILL')
            await worker.exited()
          }
        }),
      )
      await runtime.dispose()
      s3.destroy()
      vi.unstubAllEnvs()
    }
  })
}
