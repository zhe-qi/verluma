import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { parseEnv as parseDotEnv } from 'node:util'

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { eq, sql } from 'drizzle-orm'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CsvService } from '#infra/csv'
import { CurrentTx, DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { InboxService } from '#infra/inbox.layer'
import { writeSpreadsheet } from '#infra/spreadsheet'
import { createStorageObjectKey, StorageService } from '#infra/storage.layer'
import { deploymentBudget, transferPolicy } from '#infra/transfer-policy'
import { currentInstant } from '#shared/current-instant'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { hasDepartmentScope } from '#testing/module-availability'
import { importJobs, importRecords, users } from '@verluma/db/schema'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { USER_IMPORT_HEADERS } from './logic.ts'
import { importTasks } from './ports.ts'
import { createImportSourceTicketRepo } from './repo.ts'
import { preflightImport, confirmImport } from './service.ts'
import { createTasks, reconcileImportAttempt } from './tasks.ts'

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

// 仅在最外层事务提交后等待控制进程核对持久化结果。
function awaitRelease(marker: string) {
  return Effect.callback<void>((resume) => {
    const release = (message: unknown) => {
      if (message === marker) {
        process.off('message', release)
        resume(Effect.void)
      }
    }
    process.on('message', release)
    process.send?.(marker)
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

  const db = Context.get(context, DbService)
  const [preflight, commit, report] = createTasks()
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
            preflight,
            {
              ...commit,
              execute: (input, ctx) =>
                commit.execute(input, ctx).pipe(
                  Effect.provideService(DbService, {
                    ...db,
                    withTransaction: (effect, options) =>
                      Effect.gen(function* () {
                        const outer = !(yield* CurrentTx)
                        const value = yield* db.withTransaction(effect, options)
                        if (outer && value !== null) {
                          // 包括接管时的领取。先从已提交的事务外读回检查点，避免在内层保存点暂停。
                          const [job] = yield* db.use((d) =>
                            d
                              .select({
                                id: importJobs.id,
                                status: importJobs.status,
                                checkpoint: importJobs.checkpoint,
                                attempts: importJobs.attempts,
                              })
                              .from(importJobs)
                              .where(eq(importJobs.runId, ctx.runId)),
                          )
                          if (job?.status === 'running' && job.checkpoint > 0) {
                            yield* awaitRelease([job.id, job.attempts, job.checkpoint].join(':'))
                          }
                        }
                        return value
                      }),
                  }),
                ),
            },
            report,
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

  function startProcess(owner: string) {
    const child = fork(
      resolveWorkspacePath('apps/api/src/features/imports/worker-fault.integration.test.ts'),
      [owner],
      {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(NODE_ENV|PATH|TMPDIR|NO_PROXY|HATCHET_CLIENT_(NAMESPACE|TLS_STRATEGY|HOST_PORT|API_URL|LOG_LEVEL)|HATCHET_WORKER_SLOTS|VERLUMA_(TEST_(FAULT_DATABASE_URL|TRANSFER_(HATCHET_TOKEN|S3))|TRANSFER_BUDGET|CSV_ASSET_DIR)|EXCELIZE_BIN_PATH)$/.test(
              key,
            ),
          ),
        ),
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
    return { child, messages, wait, exited }
  }

  it.skipIf(!enabled).for(['csv', 'xlsx'] as const)(
    '两个独立 Worker 导入 %s，CSV 首行提交后强杀接管，XLSX 首行提交后撤权',
    { timeout: 270000 },
    async (format) => {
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
          maxRuns: 2,
          timeoutMs: 240000,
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
      const workers: ReturnType<typeof startProcess>[] = []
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
        const department = hasDepartmentScope ? prefix.toUpperCase() : ''
        if (department) {
          await runtime.runPromise(
            db.executeRows(
              sql`insert into departments(code,name) values(${department},'进程故障测试')`,
            ),
          )
        }
        const usernames = [1, 2, 3].map((n) => prefix + 'u' + n)
        const source = await runtime.runPromise(
          Effect.gen(function* () {
            return yield* writeSpreadsheet({
              format,
              policy: yield* transferPolicy('imports'),
              objectKey: yield* createStorageObjectKey('imports/sources'),
              sheets: [
                {
                  name: 'users',
                  headers: USER_IMPORT_HEADERS,
                  rows: usernames.map((name) => [
                    name,
                    '测试',
                    '',
                    'Test#' + randomUUID(),
                    department,
                    '',
                    'active',
                  ]),
                },
              ],
            })
          }),
        )
        const filename = 'users.' + format
        await runtime.runPromise(
          createImportSourceTicketRepo({
            objectKey: source.objectKey,
            originalName: filename,
            mimeType:
              format === 'csv'
                ? 'text/csv'
                : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeBytes: source.sizeBytes,
            ownerId: owner,
            departmentId: null,
          }),
        )

        workers.push(startProcess(owner), startProcess(owner))
        await Promise.all(workers.map((w) => w.wait('ready')))
        const { id } = await runtime.runPromise(
          preflightImport({
            jobType: 'users',
            originalFilename: filename,
            sourceObjectKey: source.objectKey,
          }),
        )
        const state = async () =>
          (
            await runtime.runPromise(
              db.use((d) => d.select().from(importJobs).where(eq(importJobs.id, id))),
            )
          )[0]!
        const finish = async (runId: string) =>
          expect
            .poll(() => runtime.runPromise(engine.runState(runId)), {
              timeout: 135000,
              interval: 300,
            })
            .toBe('finished')
        await expect
          .poll(async () => (await state()).stage, { timeout: 30000 })
          .toBe('confirmation')
        const preflight = await state()
        expect(preflight).toMatchObject({ totalRows: 3, validatedRows: 3, checkpoint: 0 })
        const committed = async (n: number) => {
          const job = await state()
          expect(job).toMatchObject({
            checkpoint: n,
            successRows: n,
            failedRows: 0,
            validationId: preflight.validationId,
            confirmationDigest: preflight.confirmationDigest,
          })
          const records = await runtime.runPromise(
            db.use((d) =>
              d
                .select({
                  ordinal: importRecords.ordinal,
                  committed: importRecords.committed,
                  code: importRecords.code,
                })
                .from(importRecords)
                .where(eq(importRecords.jobId, id))
                .orderBy(importRecords.ordinal),
            ),
          )
          expect(records).toEqual(
            [1, 2, 3].map((ordinal) => ({ ordinal, committed: ordinal <= n, code: null })),
          )
          const accounts = await runtime.runPromise(
            db.executeRows(sql`
            select u.username, count(a.id)::int as credentials from "user" u
            left join account a on a.user_id=u.id and a.provider_id='credential' and a.password is not null
            where u.username like ${prefix + 'u%'} group by u.id order by u.username
          `),
          )
          expect(accounts).toEqual(
            usernames.slice(0, n).map((username) => ({ username, credentials: 1 })),
          )
          return job
        }
        const atCheckpoint = async (attempt: number, n: number) => {
          const marker = [id, attempt, n].join(':')
          await expect
            .poll(() => workers.some((w) => w.messages.has(marker)), {
              timeout: 30000,
              interval: 100,
            })
            .toBe(true)
          const job = await committed(n)
          expect(job).toMatchObject({ status: 'running', stage: 'commit', attempts: attempt })
          const worker = workers.find((w) => w.messages.has(marker))!
          return { worker, job, marker }
        }
        await committed(0)
        await runtime.runPromise(
          confirmImport({ id, validationId: preflight.validationId!, confirmedRows: 3 }),
        )
        const first = await atCheckpoint(1, 1)
        const started = performance.now()
        if (format === 'csv') {
          const reconcile = () =>
            runtime.runPromise(
              Effect.flatMap(currentInstant, (now) => reconcileImportAttempt(first.job, now)),
            )
          expect(await reconcile()).toBe(0)
          const duplicate = await runtime.runPromise(
            engine.runNoWait(importTasks.commit, { importJobId: id, protocolVersion: 1 }),
          )
          await finish(duplicate.runId)
          expect((await committed(1)).attemptId).toBe(first.job.attemptId)
          expect(first.worker.child.kill('SIGKILL')).toBe(true)
          await first.worker.exited()
          expect(first.worker.child.signalCode).toBe('SIGKILL')
          await finish(first.job.runId!)
          expect(
            await runtime.runPromise(storage.headObject(preflight.snapshot!.objectKey)),
          ).not.toBeNull()
          expect(await reconcile()).toBe(1)
          const next = await atCheckpoint(2, 1)
          expect(next.worker.child.pid).not.toBe(first.worker.child.pid)
          expect(next.job.attemptId).not.toBe(first.job.attemptId)
          expect(next.job.snapshot).toEqual(preflight.snapshot)
          next.worker.child.send(next.marker)
          const second = await atCheckpoint(2, 2)
          second.worker.child.send(second.marker)
          const third = await atCheckpoint(2, 3)
          third.worker.child.send(third.marker)
          await finish(next.job.runId!)
          expect(await committed(3)).toMatchObject({
            status: 'succeeded',
            stage: 'done',
            attempts: 2,
          })
        } else {
          await runtime.runPromise(
            db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner))),
          )
          first.worker.child.send(first.marker)
          await finish(first.job.runId!)
          expect(await committed(1)).toMatchObject({
            status: 'failed',
            stage: 'done',
            attempts: 1,
            errorCode: 'FORBIDDEN',
          })
        }
        expect(
          await runtime.runPromise(
            db.executeRows(sql`
          select action from audit_logs where resource_id=${id} order by action
        `),
          ),
        ).toEqual([{ action: 'import:confirm' }, { action: 'import:preflight' }])
        expect(
          await runtime.runPromise(
            db.executeRows(sql`
          select count(*)::int as messages from user_notifications where recipient_id=${owner}::uuid and meta->>'jobId'=${id}
        `),
          ),
        ).toEqual([{ messages: 1 }])
        expect(await runtime.runPromise(storage.headObject(source.objectKey))).toBeNull()
        expect(
          await runtime.runPromise(storage.headObject(preflight.snapshot!.objectKey)),
        ).toBeNull()
        process.stdout.write(
          JSON.stringify({ format, elapsedMs: Math.round(performance.now() - started) }) + '\n',
        )
      } finally {
        await Promise.all(
          workers.map(async (w) => {
            if (w.child.exitCode === null && w.child.signalCode === null) {
              w.child.kill('SIGKILL')
              await w.exited()
            }
          }),
        )
        await runtime.dispose()
        s3.destroy()
        vi.unstubAllEnvs()
      }
    },
  )
}
