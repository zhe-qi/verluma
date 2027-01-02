import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it as effectIt } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect'
import { TestClock } from 'effect/testing'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService, mapPgError } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import { StorageService } from '#infra/storage.layer'
import { CsvService } from '#infra/table-capabilities'
import { transferPolicy, deploymentBudget } from '#infra/transfer-policy'
import { writeSpreadsheet } from '#infra/transfer-sheet'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { whileWriterHoldsLock } from '#testing/postgres-lock'
import {
  auditLayerStub,
  hatchetLayerStub,
  inboxLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import {
  importJobs,
  importAttempts,
  importRecords,
  outboxEvents,
  resources,
  roles,
  storageDeleteQueue,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { collectStaleStorageObjects } from '../resources/tasks.ts'
import { prepareUserProvisioning } from '../users/provisioning.ts'
import { USER_IMPORT_HEADERS } from './logic.ts'
import { moduleManifest } from './module.ts'
import {
  pruneImportRecordsRepo,
  claimImportJobAtomicRepo,
  updateImportJobRepo,
  commitImportRowRepo,
  lockActiveImportRepo,
  createImportSourceTicketRepo,
  findExistingImportUsersRepo,
  importConflictField,
  insertImportedUserRepo,
} from './repo.ts'
import {
  buildImportTemplate,
  confirmImport,
  cancelImport,
  listImportIssues,
  getImportJobById,
  listImportJobs,
  presignImportUpload,
  presignImportErrorReportDownload,
  presignImportResourceDownload,
  preflightImport,
} from './service.ts'
import {
  createTasks,
  executeImportJob,
  reconcileImportAttempt,
  reconcileStaleImportJobs,
} from './tasks.ts'

const IMPORT_PASSWORD = 'ImportPass#1234'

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
  traceId: 'trace-imports-service-test',
  sessionId: 'sess-imports-service-test',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
  authMode: 'cookie',
  user: adminActor,
}

const otherActor: AuthenticatedUser = {
  ...adminActor,
  id: SEED_IDS.userMember,
  isSuperAdmin: false,
  roles: [
    {
      id: SEED_IDS.roleMember,
      code: 'member',
      dataScope: 'SELF_ONLY',
      customDepartmentIds: [],
      scopeOverrides: [],
      permissions: ['user:write', 'import:read', 'import:create'],
    },
  ],
}

/** 断言 Exit 为失败并返回脱敏后的错误，避免在 Effect.gen 内写条件 expect */
function squashFailure<A, E>(exit: Exit.Exit<A, E>): unknown {
  expect(Exit.isFailure(exit)).toBe(true)
  return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
}

function buildValidCsv(username: string): Uint8Array {
  const content = [
    USER_IMPORT_HEADERS.join(','),
    `${username},集成测试用户,${username}@verluma.dev,${IMPORT_PASSWORD},${hasDepartmentScope ? 'RD' : ''},,active`,
  ].join('\n')
  return new Uint8Array(Buffer.from(`\uFEFF${content}`, 'utf8'))
}

const moduleJobInput = {
  protocolVersion: 1,
  stage: 'done' as const,
  ownerId: SEED_IDS.userSuperAdmin,
  jobType: 'users' as const,
  sourceObjectKey: 'objects/source-fixture',
  sourceEtag: 'fixture-etag',
  originalFilename: '用户.csv',
}

// 部门模块缺失时数据范围恒退化为 SELF_ONLY，涉及停用角色/部门范围的用例不可达。
// 跳过会在 CI 报告中可见，删除测试文件会让其余用例的覆盖静默消失。
const effectItWithDepartments = hasDepartmentScope ? effectIt.effect : effectIt.effect.skip

describe('imports 服务失败路径与内容校验回归', () => {
  let harness: PgliteTestHarness
  const csvRuntime = ManagedRuntime.make(CsvService.layer)
  let csvLayer: Layer.Layer<CsvService>

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    csvLayer = Layer.succeed(CsvService, await csvRuntime.runPromise(CsvService))
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await csvRuntime.dispose()
    await harness.close()
  })

  function buildTestLayer(inbox: DeliveredUserNotification[], sse: SseHarness) {
    return Layer.mergeAll(
      harness.dbLayer,
      csvLayer,
      auditLayerStub(),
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
        .runInRollbackTx(({ flushAfterCommit }) =>
          build({ inbox, sse }).pipe(Effect.tap(() => flushAfterCommit)),
        )
        .pipe(Effect.provide(buildTestLayer(inbox, sse))) as Effect.Effect<void, E, never>,
    )
    return { inbox, sse }
  }

  function uploadForValidation(filename: string, body: Uint8Array, mimeType: string) {
    return Effect.gen(function* () {
      const storage = yield* StorageService
      const uploaded = yield* storage.putObject({ prefix: 'imports/sources', mimeType, body })
      yield* createImportSourceTicketRepo({
        objectKey: uploaded.objectKey,
        originalName: filename,
        mimeType,
        sizeBytes: uploaded.sizeBytes,
        ownerId: adminActor.id,
        departmentId: adminActor.departmentId,
      })
      return {
        jobType: 'users' as const,
        originalFilename: filename,
        sourceObjectKey: uploaded.objectKey,
      }
    })
  }

  function runStage(id: string, stage: 'preflight' | 'commit' | 'report') {
    return executeImportJob(stage, { importJobId: id, protocolVersion: 1 }, randomUUID())
  }
  function uploadAndCreateJob(filename: string, body: Uint8Array, mimeType: string) {
    return Effect.gen(function* () {
      const source = yield* uploadForValidation(filename, body, mimeType)
      const accepted = yield* preflightImport(source)
      yield* runStage(accepted.id, 'preflight')
      const preview = yield* getImportJobById(accepted.id)
      const job = yield* confirmImport({
        id: preview.id,
        validationId: preview.validationId!,
        confirmedRows: preview.validatedRows!,
      })
      return { job, objectKey: source.sourceObjectKey }
    })
  }

  it('历史任务与无版本消息均不可执行，新任务列表不泄露源对象键', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const [legacy] = yield* db.use((d) =>
          d
            .insert(importJobs)
            .values({ ...moduleJobInput, protocolVersion: null, stage: 'commit' })
            .returning(),
        )
        const task = createTasks()[1]
        const context = {
          runId: 'old',
          taskName: task.name,
          attempt: 1,
          traceId: 'old',
          signal: new AbortController().signal,
        }
        const message = { importJobId: legacy!.id }
        expect(squashFailure(yield* Effect.exit(task.execute(message, context)))).toMatchObject({
          code: 'VALIDATION_ERROR',
        })
        expect(yield* task.execute({ ...message, protocolVersion: 1 }, context)).toMatchObject({
          outcome: 'skipped',
        })
        expect(
          yield* db.use((d) => d.$count(importAttempts, eq(importAttempts.jobId, legacy!.id))),
        ).toBe(0)
        const page = yield* listImportJobs({
          page: 1,
          pageSize: 100,
          sortBy: 'createdAt',
          sortOrder: 'desc',
        })
        expect(page.items.some((item) => item.id === legacy!.id)).toBe(false)
        expect(page.items.some((item) => 'sourceObjectKey' in item)).toBe(false)
      }),
    )
  })
  effectIt.effect('无法登记投递意图时，任务和源文件凭证的认领同时回滚', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const filename = 'outbox-rollback.csv'
      const error = yield* Effect.acquireUseRelease(
        Effect.promise(() => harness.pg.exec('REVOKE INSERT ON outbox_events FROM app_user')),
        () =>
          Effect.flip(uploadAndCreateJob(filename, buildValidCsv('outbox_rollback'), 'text/csv')),
        () => Effect.promise(() => harness.pg.exec('GRANT INSERT ON outbox_events TO app_user')),
      )
      assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
      const tickets = yield* db.use((d) =>
        d
          .select({ status: resources.status, key: resources.objectKey })
          .from(resources)
          .where(eq(resources.originalName, filename)),
      )
      assert.lengthOf(tickets, 1)
      assert.strictEqual(tickets[0]!.status, 'pending')
      assert.isEmpty(
        yield* db.use((d) =>
          d
            .select({ id: importJobs.id })
            .from(importJobs)
            .where(eq(importJobs.sourceObjectKey, tickets[0]!.key)),
        ),
      )
      assert.isEmpty(yield* db.use((d) => d.select({ id: outboxEvents.id }).from(outboxEvents)))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('拒绝其他有导入权限的用户使用源文件凭证，且不访问或删除对象', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const signed = yield* presignImportUpload({
        jobType: 'users',
        filename: 'users.csv',
        mimeType: 'text/csv',
        sizeBytes: 10,
      })
      assert.match(signed.objectKey, /^imports\/sources\//)
      const head = vi.fn<typeof storage.headObject>(storage.headObject)
      const rejected = yield* preflightImport({
        jobType: 'users',
        originalFilename: 'users.csv',
        sourceObjectKey: signed.objectKey,
      }).pipe(
        Effect.provideService(CurrentActor, otherActor),
        Effect.provideService(CurrentRequestContext, { ...requestContext, user: otherActor }),
        Effect.provideService(StorageService, StorageService.of({ ...storage, headObject: head })),
        Effect.flip,
      )
      assert.strictEqual(rejected.code, 'DATA_SCOPE_DENIED')
      assert.lengthOf(head.mock.calls, 0)
      assert.isNotNull(yield* storage.headObject(signed.objectKey))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  it('无版本导入源仅有弱 ETag 时不认领上传凭证', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const storage = yield* StorageService
        const source = yield* uploadForValidation(
          'weak.csv',
          buildValidCsv('weak_etag'),
          'text/csv',
        )
        const rejected = yield* preflightImport(source).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            headObject: (key) =>
              storage
                .headObject(key)
                .pipe(Effect.map((head) => head && { ...head, versionId: null, etag: 'W/"weak"' })),
          }),
          Effect.flip,
        )
        assert.strictEqual(rejected.status, 422)
        assert.strictEqual((yield* preflightImport(source)).status, 'pending')
      }),
    )
  })

  effectIt.effect('拒绝将导入错误报告作为源文件，且不访问或删除报告对象', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const report = yield* storage.putObject({
        prefix: 'imports/sources',
        mimeType: 'text/csv',
        body: buildValidCsv('report_fixture'),
      })
      yield* db.use((d) =>
        d.insert(resources).values({
          objectKey: report.objectKey,
          originalName: 'report.csv',
          mimeType: 'text/csv',
          sizeBytes: 10,
          ownerId: adminActor.id,
          purpose: 'import_error_report',
          status: 'uploaded',
        }),
      )
      const head = vi.fn<typeof storage.headObject>(storage.headObject)
      const rejected = yield* preflightImport({
        jobType: 'users',
        originalFilename: 'report.csv',
        sourceObjectKey: report.objectKey,
      }).pipe(
        Effect.provideService(StorageService, StorageService.of({ ...storage, headObject: head })),
        Effect.flip,
      )
      assert.strictEqual(rejected.code, 'DATA_SCOPE_DENIED')
      assert.lengthOf(head.mock.calls, 0)
      assert.isNotNull(yield* storage.headObject(report.objectKey))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('过期凭证拒绝认领，巡检在对象删除失败后重试', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const signed = yield* presignImportUpload({
        jobType: 'users',
        filename: 'users.csv',
        mimeType: 'text/csv',
        sizeBytes: 10,
      })
      yield* TestClock.adjust('16 minutes')
      const head = vi.fn<typeof storage.headObject>(storage.headObject)
      const rejected = yield* preflightImport({
        jobType: 'users',
        originalFilename: 'users.csv',
        sourceObjectKey: signed.objectKey,
      }).pipe(
        Effect.provideService(StorageService, StorageService.of({ ...storage, headObject: head })),
        Effect.flip,
      )
      assert.strictEqual(rejected.code, 'UNPROCESSABLE_ENTITY')
      assert.include(rejected.message, '凭证已过期')
      assert.lengthOf(head.mock.calls, 0)
      yield* reconcileStaleImportJobs().pipe(
        Effect.provideService(
          StorageService,
          StorageService.of({
            ...storage,
            deleteObject: () => appError('INTERNAL_SERVER_ERROR'),
          }),
        ),
      )
      assert.isNotNull(yield* storage.headObject(signed.objectKey))
      const db = yield* DbService
      const readQueue = db.use((d) =>
        d
          .select()
          .from(storageDeleteQueue)
          .where(eq(storageDeleteQueue.objectKey, signed.objectKey)),
      )
      assert.lengthOf(yield* readQueue, 1)
      const [ticket] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.objectKey, signed.objectKey)),
      )
      assert.isNotNull(ticket?.deletedAt)

      yield* collectStaleStorageObjects().pipe(
        Effect.provideService(StorageService, {
          ...storage,
          deleteObject: () => appError('INTERNAL_SERVER_ERROR'),
        }),
      )
      const [retry] = yield* readQueue
      assert.strictEqual(retry?.attempts, 1)
      assert.strictEqual(retry?.lastError, 'INTERNAL_SERVER_ERROR')
      yield* collectStaleStorageObjects()
      assert.isNotNull(yield* storage.headObject(signed.objectKey))
      yield* TestClock.adjust('1 minute')
      yield* collectStaleStorageObjects()
      assert.isNull(yield* storage.headObject(signed.objectKey))
      assert.lengthOf(yield* readQueue, 0)
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('两个请求同时通过凭证预检时仅一个可认领，源文件仍可供任务读取', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const source = yield* uploadForValidation('users.csv', buildValidCsv('one_claim'), 'text/csv')
      const ready = yield* Deferred.make<void>()
      const head = vi.fn<typeof storage.headObject>((key) =>
        Effect.gen(function* () {
          const saved = yield* storage.headObject(key)
          if (head.mock.calls.length === 2) {
            yield* Deferred.succeed(ready, undefined)
          }
          yield* Deferred.await(ready)
          return saved
        }),
      )
      const create = preflightImport(source)
      const exits = yield* Effect.all([Effect.exit(create), Effect.exit(create)], {
        concurrency: 2,
      }).pipe(
        Effect.provideService(StorageService, StorageService.of({ ...storage, headObject: head })),
      )

      assert.lengthOf(head.mock.calls, 2)
      const succeeded = exits.filter(Exit.isSuccess)
      assert.lengthOf(succeeded, 1)
      const failed = exits.filter(Exit.isFailure)
      assert.lengthOf(failed, 1)
      assert.propertyVal(Cause.squash(failed[0]!.cause), 'code', 'CONFLICT')
      const db = yield* DbService
      const jobs = yield* db.use((d) =>
        d
          .select({ id: importJobs.id })
          .from(importJobs)
          .where(eq(importJobs.sourceObjectKey, source.sourceObjectKey)),
      )
      assert.deepEqual(
        jobs,
        succeeded.map(({ value }) => ({ id: value.id })),
      )
      assert.isNotNull(yield* storage.headObject(source.sourceObjectKey))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  effectIt.effect('已认领源跨越原始凭证期限仍有效，过期确认不能与回收同时成功', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const source = yield* uploadForValidation(
        'queued.csv',
        buildValidCsv('queued_import'),
        'text/csv',
      )
      const budget = deploymentBudget()
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.stubEnv('VERLUMA_TRANSFER_BUDGET', JSON.stringify({ ...budget, timeoutMs: 3600000 })),
        ),
        () =>
          Effect.gen(function* () {
            const { id } = yield* preflightImport(source)
            yield* TestClock.adjust('16 minutes')
            yield* reconcileStaleImportJobs()
            assert.isNotNull(yield* storage.headObject(source.sourceObjectKey))
            yield* runStage(id, 'preflight')
            const ready = yield* getImportJobById(id)
            assert.equal(ready.stage, 'confirmation')
            yield* TestClock.adjust('24 hours')
            const refused = yield* Effect.flip(
              confirmImport({ id, validationId: ready.validationId!, confirmedRows: 1 }),
            )
            assert.equal(refused.code, 'STATE_TRANSITION_CONFLICT')
            yield* reconcileStaleImportJobs()
            assert.equal((yield* getImportJobById(id)).errorCode, 'DEADLINE_EXCEEDED')
            assert.equal(
              yield* db.use((d) => d.$count(users, eq(users.username, 'queued_import'))),
              0,
            )
            assert.isNull(yield* storage.headObject(source.sourceObjectKey))
          }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      )
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  it('取消只生效一次，旧执行丢失提交权限，巡检和迟到投递均不能重新开启', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const { job } = yield* uploadAndCreateJob(
          'cancel.csv',
          buildValidCsv('cancelled_user'),
          'text/csv',
        )
        const first = yield* claimImportJobAtomicRepo(job.id, 'commit', 'first-run', null)
        expect(first).not.toBeNull()
        expect(yield* claimImportJobAtomicRepo(job.id, 'commit', 'duplicate', null)).toBeNull()
        const receipt = yield* cancelImport(job.id)
        expect(receipt).toMatchObject({
          status: 'failed',
          stage: 'cancelled',
          errorCode: 'CANCELLED',
        })
        expect(yield* cancelImport(job.id)).toEqual(receipt)
        // 允许过期清理也不能放宽状态表，再次读取的终态快照不能用于重启任务。
        const [cancelled] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(
          (yield* Effect.flip(updateImportJobRepo(cancelled!, { status: 'pending' }, true))).code,
        ).toBe('STATE_TRANSITION_CONFLICT')
        expect(yield* getImportJobById(job.id)).toEqual(receipt)
        expect((yield* Effect.flip(lockActiveImportRepo(first!))).code).toBe(
          'STATE_TRANSITION_CONFLICT',
        )
        expect(yield* runStage(job.id, 'commit')).toMatchObject({ outcome: 'skipped' })
        expect(yield* db.use((d) => d.$count(users, eq(users.username, 'cancelled_user')))).toBe(0)
      }),
    )
  })

  effectIt.effect('调度状态未知时保留源，确认执行结束后仅接管未提交行，拒绝旧执行', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const hatchet = yield* HatchetService
      const body = Buffer.concat([
        buildValidCsv('resume_first'),
        Buffer.from(
          '\nresume_next,续行,, ' +
            IMPORT_PASSWORD +
            ',' +
            (hasDepartmentScope ? 'RD' : '') +
            ',,active',
        ),
      ])
      const { job, objectKey } = yield* uploadAndCreateJob('resume.csv', body, 'text/csv')
      yield* TestClock.adjust('1 second')
      const lost = yield* claimImportJobAtomicRepo(job.id, 'commit', 'lost', null)
      const [record] = yield* db.use((d) =>
        d
          .select()
          .from(importRecords)
          .where(eq(importRecords.jobId, job.id))
          .orderBy(importRecords.ordinal)
          .limit(1),
      )
      const provisioning = yield* prepareUserProvisioning({
        username: 'resume_first',
        email: 'resume_first@verluma.dev',
        password: IMPORT_PASSWORD,
      })
      yield* TestClock.adjust('1 second')
      yield* db.withTransaction(
        Effect.gen(function* () {
          yield* lockActiveImportRepo(lost!)
          yield* insertImportedUserRepo({
            provisioning,
            name: '续行测试',
            status: 'active',
            departmentId: null,
            grants: [],
          })
          yield* commitImportRowRepo(lost!, record!, null)
        }),
      )
      yield* TestClock.adjust('2 minutes')
      yield* reconcileStaleImportJobs()
      assert.isNotNull(yield* storage.headObject(objectKey))
      assert.equal((yield* getImportJobById(job.id)).status, 'running')
      yield* reconcileStaleImportJobs().pipe(
        Effect.provideService(HatchetService, {
          ...hatchet,
          runState: () => Effect.succeed('finished'),
        }),
      )
      assert.equal((yield* getImportJobById(job.id)).status, 'pending')
      assert.equal(
        (yield* Effect.flip(lockActiveImportRepo(lost!))).code,
        'STATE_TRANSITION_CONFLICT',
      )
      yield* runStage(job.id, 'commit')
      assert.include(yield* getImportJobById(job.id), {
        status: 'succeeded',
        attempts: 2,
        checkpoint: 2,
        successRows: 2,
        failedRows: 0,
      })
      for (const username of ['resume_first', 'resume_next']) {
        assert.equal(yield* db.use((d) => d.$count(users, eq(users.username, username))), 1)
      }
      assert.isNull(yield* storage.headObject(objectKey))
    }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )
  it('旧票据和跨权限调用均在读取对象前拒绝', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const source = yield* uploadForValidation('legacy.csv', buildValidCsv('legacy'), 'text/csv')
        yield* db.use((d) =>
          d
            .update(resources)
            .set({ extra: null })
            .where(eq(resources.objectKey, source.sourceObjectKey)),
        )
        const headObject = vi.fn<typeof storage.headObject>(storage.headObject)
        const refused = yield* preflightImport(source).pipe(
          Effect.provideService(StorageService, { ...storage, headObject }),
          Effect.flip,
        )
        expect(refused.code).toBe('DATA_SCOPE_DENIED')
        expect(headObject).not.toHaveBeenCalled()
      }),
    )
  })

  it('二进制伪装 CSV 只在后台失败，错误和通知不含文件内容', async () => {
    const secret = 'PRIVATE_MARKER_8472'
    let jobId = ''
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const source = yield* uploadForValidation(
          'bad.csv',
          Buffer.from(USER_IMPORT_HEADERS.join(',') + '\n' + secret + '\0'),
          'text/csv',
        )
        const job = yield* preflightImport(source)
        jobId = job.id
        expect(job).toMatchObject({
          status: 'pending',
          stage: 'preflight',
          attempts: 0,
          validationId: null,
        })
        const error = yield* Effect.flip(runStage(job.id, 'preflight'))
        expect(error.code).toBe('UNPROCESSABLE_ENTITY')
        const state = yield* getImportJobById(job.id)
        expect(state).toMatchObject({
          status: 'failed',
          stage: 'done',
          validationId: null,
          attempts: 1,
          errorCode: 'UNPROCESSABLE_ENTITY',
        })
        expect(JSON.stringify([state, error])).not.toContain(secret)
        expect(
          yield* db.use((d) =>
            d.$count(storageDeleteQueue, eq(storageDeleteQueue.objectKey, source.sourceObjectKey)),
          ),
        ).toBe(1)
        expect(yield* runStage(job.id, 'preflight')).toMatchObject({ outcome: 'skipped' })
      }),
    )
    const notice = inbox.find((item) => item.title === '异步导入失败')
    expect(notice?.actionUrl).toBe(`/system/exports?tab=imports&id=${jobId}`)
    expect(sse.events.some((item) => item.event === 'import.failed')).toBe(true)
    expect(JSON.stringify([inbox, sse.events])).not.toContain(secret)
  })

  it('失败摘要、任务错误码、通知和抛给调度器的错误都不透传存储错误内容', async () => {
    const secret = 'SYNTHETIC_PRIVATE_MARKER_388'
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const source = yield* uploadForValidation(
          'denied.csv',
          buildValidCsv('redacted'),
          'text/csv',
        )
        const job = yield* preflightImport(source)
        const injected = appError(
          'UNPROCESSABLE_ENTITY',
          { reason: secret },
          { why: secret, fix: secret, cause: new Error(secret) },
        )
        const error = yield* runStage(job.id, 'preflight').pipe(
          Effect.provideService(StorageService, { ...storage, downloadTo: () => injected }),
          Effect.flip,
        )
        const state = yield* getImportJobById(job.id)
        const attempts = yield* db.use((d) =>
          d.select().from(importAttempts).where(eq(importAttempts.jobId, job.id)),
        )
        expect(state).toMatchObject({
          errorCode: 'UNPROCESSABLE_ENTITY',
          checkpoint: 0,
          validationId: null,
        })
        expect(error.code).toBe('UNPROCESSABLE_ENTITY')
        expect(JSON.stringify([state, attempts, error])).not.toContain(secret)
        expect(Cause.pretty(Cause.fail(error))).not.toContain(secret)
      }),
    )
    expect(JSON.stringify([inbox, sse.events])).not.toContain(secret)
  })

  it('过期校验、错误行数、其他账号、未确认执行和重复确认不产生业务写入或重复投递', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const source = yield* uploadForValidation(
          'confirm.csv',
          buildValidCsv('validated_user'),
          'text/csv',
        )
        const { id } = yield* preflightImport(source)
        expect(yield* runStage(id, 'commit')).toMatchObject({ outcome: 'skipped' })
        yield* runStage(id, 'preflight')
        const preview = yield* getImportJobById(id)
        const input = { id, validationId: preview.validationId!, confirmedRows: 1 }
        expect(
          (yield* Effect.flip(confirmImport({ ...input, validationId: randomUUID() }))).status,
        ).toBe(422)
        expect((yield* Effect.flip(confirmImport({ ...input, confirmedRows: 2 }))).status).toBe(422)
        expect(
          (yield* confirmImport(input).pipe(
            Effect.provideService(CurrentActor, otherActor),
            Effect.flip,
          )).code,
        ).toBe('DATA_SCOPE_DENIED')
        yield* confirmImport(input)
        expect((yield* Effect.flip(confirmImport(input))).status).toBe(422)
        const events = yield* db.use((d) =>
          d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, id)),
        )
        expect(events.map((e) => e.taskName).sort()).toEqual([
          'system.import.commit',
          'system.import.preflight',
        ])
        expect(
          events.every(
            (e) =>
              JSON.stringify(Object.keys(e.input).sort()) ===
              JSON.stringify(['importJobId', 'protocolVersion']),
          ),
        ).toBe(true)
        expect(yield* db.use((d) => d.$count(users, eq(users.username, 'validated_user')))).toBe(0)
      }),
    )
  })

  it('无版本存储覆盖已验私有快照后拒绝首行写入', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const { job } = yield* uploadAndCreateJob('old.csv', buildValidCsv('original'), 'text/csv')
        const [row] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(row!.snapshot!.objectKey).not.toBe(row!.sourceObjectKey)
        yield* storage.putObject({
          objectKey: row!.snapshot!.objectKey,
          mimeType: 'text/csv',
          body: buildValidCsv('replaced'),
        })
        expect((yield* Effect.flip(runStage(job.id, 'commit'))).status).toBe(409)
        expect(yield* getImportJobById(job.id)).toMatchObject({
          stage: 'done',
          status: 'failed',
          successRows: 0,
        })
        for (const username of ['original', 'replaced']) {
          expect(yield* db.use((d) => d.$count(users, eq(users.username, username)))).toBe(0)
        }
      }).pipe(Effect.provide(storageLayerStub(undefined, { versioned: false }))),
    )
  })

  it('校验记录缺失或确认集合篡改时所有业务行均不写入', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const { job } = yield* uploadAndCreateJob(
          'tampered.csv',
          buildValidCsv('tampered'),
          'text/csv',
        )
        yield* db.use((d) =>
          d.update(importRecords).set({ line: 55 }).where(eq(importRecords.jobId, job.id)),
        )
        expect((yield* Effect.flip(runStage(job.id, 'commit'))).code).toBe('UNPROCESSABLE_ENTITY')
        expect(yield* db.use((d) => d.$count(users, eq(users.username, 'tampered')))).toBe(0)
      }),
    )
  })

  it('跨数据库分页去重，保留 CSV 物理行与列数，不持久化初始密码或整行', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const first = Array.from(
          { length: 256 },
          (_, i) =>
            'name_' +
            i +
            ',姓名,, ' +
            IMPORT_PASSWORD +
            ',' +
            (hasDepartmentScope ? 'RD' : '') +
            ',,active',
        )
        const csv = [
          USER_IMPORT_HEADERS.join(','),
          ...first,
          first[0],
          '"跨\n行",' + IMPORT_PASSWORD,
          '',
          first[2],
        ].join('\n')
        const { id } = yield* preflightImport(
          yield* uploadForValidation('wide.csv', Buffer.from(csv), 'text/csv'),
        )
        yield* runStage(id, 'preflight')
        const page = yield* listImportIssues({ id, page: 1, pageSize: 2 })
        expect(page.items).toMatchObject([
          { ordinal: 257, rowNumber: 258, code: 'DUPLICATE_USERNAME' },
          { ordinal: 258, rowNumber: 259, code: 'COLUMN_COUNT', field: null },
        ])
        expect(page.pagination.total).toBe(3)
        expect((yield* listImportIssues({ id, page: 2, pageSize: 2 })).items).toMatchObject([
          { ordinal: 259, rowNumber: 262 },
        ])
        const records = yield* db.use((d) =>
          d.select().from(importRecords).where(eq(importRecords.jobId, id)),
        )
        expect(JSON.stringify(records)).not.toContain(IMPORT_PASSWORD)
        expect(yield* getImportJobById(id)).toMatchObject({ totalRows: 259, validatedRows: 256 })
      }),
    )
  })
  it.each([false, true])('禁止强制改密发起人的行写入（读取后改密标记=%s）', async (afterRead) => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const storage = yield* StorageService
        const db = yield* DbService
        const { job } = yield* uploadAndCreateJob(
          'locked.csv',
          buildValidCsv('locked_import'),
          'text/csv',
        )
        const requirePasswordChange = db.use((d) =>
          d.update(users).set({ mustChangePassword: true }).where(eq(users.id, adminActor.id)),
        )
        const downloadTo = vi.fn<typeof storage.downloadTo>((request) =>
          storage
            .downloadTo(request)
            .pipe(Effect.tap(() => (afterRead ? requirePasswordChange : Effect.void))),
        )
        if (!afterRead) {
          yield* requirePasswordChange
        }
        const rejected = yield* runStage(job.id, 'commit').pipe(
          Effect.provideService(StorageService, { ...storage, downloadTo }),
          Effect.flip,
        )
        expect(rejected.code).toBe('PASSWORD_CHANGE_REQUIRED')
        expect(downloadTo).toHaveBeenCalledTimes(afterRead ? 1 : 0)
        const [current] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(current?.status).toBe('failed')
        expect(current?.completedAt).toBeInstanceOf(Temporal.Instant)
        const inserted = yield* db.use((d) =>
          d.select({ id: users.id }).from(users).where(eq(users.username, 'locked_import')),
        )
        expect(inserted).toHaveLength(0)
      }),
    )
  })

  it('带 BOM 的 CSV 和真实 XLSX 均可导入，重复任务不写入且只发布一次', async () => {
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const policy = yield* transferPolicy('imports')
        const generated = yield* writeSpreadsheet({
          format: 'xlsx',
          policy,
          objectKey: 'imports/test/' + randomUUID(),
          sheets: [
            {
              name: 'users',
              headers: USER_IMPORT_HEADERS,
              rows: [
                [
                  'xlsx_service_ok',
                  '姓名',
                  '',
                  IMPORT_PASSWORD,
                  hasDepartmentScope ? 'RD' : '',
                  '',
                  'active',
                ],
              ],
            },
          ],
        })
        const body = yield* storage.getObject(generated.objectKey)
        const jobs = [
          yield* uploadAndCreateJob('users.csv', buildValidCsv('csv_service_ok'), 'text/csv'),
          yield* uploadAndCreateJob(
            'users.xlsx',
            body!,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          ),
        ]
        for (const { job } of jobs) {
          const [intent] = yield* db.use((d) =>
            d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, job.id)),
          )
          expect(intent).toMatchObject({
            input: { importJobId: job.id, protocolVersion: 1 },
            traceId: requestContext.traceId,
          })
          const task = createTasks()[1]
          const ctx = {
            runId: randomUUID(),
            taskName: task.name,
            attempt: 1,
            traceId: 'job',
            signal: new AbortController().signal,
          }
          const outcome = yield* task.execute({ ...intent!.input, outboxEventId: intent!.id }, ctx)
          expect(outcome).toMatchObject({ outcome: 'succeeded', successRows: 1 })
          expect(yield* runStage(job.id, 'commit')).toMatchObject({ outcome: 'skipped' })
          expect(yield* getImportJobById(job.id)).toMatchObject({
            status: 'succeeded',
            checkpoint: 1,
            attempts: 1,
          })
        }
      }),
    )
    expect(inbox.filter((item) => item.title === '异步导入已完成')).toHaveLength(2)
    expect(sse.events.filter((item) => item.event === 'import.completed')).toHaveLength(2)
  })
  it('Excel 乱序预检绑定列号，提交与失败报告按同一列序解析并清除密码', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const department = hasDepartmentScope ? 'RD' : ''
        const file = yield* writeSpreadsheet({
          format: 'xlsx',
          policy: yield* transferPolicy('imports'),
          objectKey: 'imports/test/' + randomUUID(),
          sheets: [
            {
              name: 'users',
              headers: [
                'Password',
                '姓名',
                '登录账号',
                'Email Adress',
                '部门代码',
                'Role Codes',
                '状态',
              ],
              rows: [
                [
                  IMPORT_PASSWORD,
                  '示例甲',
                  'mapped_ok',
                  'mapped@example.test',
                  department,
                  '',
                  'active',
                ],
                [IMPORT_PASSWORD, '示例乙', 'mapped_invalid', 'invalid', department, '', 'active'],
                [IMPORT_PASSWORD, '示例丙', 'mapped_extra', '', department, '', 'active'],
              ],
            },
          ],
        })
        const body = yield* storage.getObject(file.objectKey)
        // 写入器要求等宽，直接向最后一行追加表头以外的单元格，模拟人工修改。
        const workbook = unzipSync(body!)
        const sheet = 'xl/worksheets/sheet1.xml'
        workbook[sheet] = strToU8(
          strFromU8(workbook[sheet]!).replace(
            /<\/row>(?![\s\S]*<\/row>)/u,
            '<c r="H4"><v>1</v></c></row>',
          ),
        )
        const source = yield* uploadForValidation(
          'mapped.xlsx',
          zipSync(workbook),
          'application/octet-stream',
        )
        const { id } = yield* preflightImport(source)
        expect(yield* runStage(id, 'preflight')).toMatchObject({ outcome: 'confirmation' })
        const preview = yield* getImportJobById(id)
        expect(preview).toMatchObject({
          columnOrder: [2, 1, 3, 0, 4, 5, 6],
          totalRows: 3,
          validatedRows: 1,
        })
        expect(JSON.stringify(preview)).not.toMatch(/示例甲|mapped_ok|Email Adress|ImportPass/)
        const [job] = yield* db.use((d) => d.select().from(importJobs).where(eq(importJobs.id, id)))
        const input = { id, validationId: preview.validationId!, confirmedRows: 1 }
        yield* db.use((d) =>
          d
            .update(importJobs)
            .set({ snapshot: { ...job!.snapshot!, columnOrder: [0, 1, 3, 2, 4, 5, 6] } })
            .where(eq(importJobs.id, id)),
        )
        expect((yield* Effect.flip(confirmImport(input))).code).toBe('UNPROCESSABLE_ENTITY')
        expect((yield* getImportJobById(id)).stage).toBe('confirmation')
        yield* db.use((d) =>
          d.update(importJobs).set({ snapshot: job!.snapshot }).where(eq(importJobs.id, id)),
        )
        yield* confirmImport(input)
        expect(yield* runStage(id, 'commit')).toMatchObject({ outcome: 'report' })
        expect(yield* runStage(id, 'report')).toMatchObject({
          outcome: 'partial_failed',
          successRows: 1,
          failedRows: 2,
        })
        const [user] = yield* db.use((d) =>
          d.select().from(users).where(eq(users.username, 'mapped_ok')),
        )
        expect(user).toMatchObject({ name: '示例甲', email: 'mapped@example.test' })
        const done = yield* getImportJobById(id)
        const [report] = yield* db.use((d) =>
          d.select().from(resources).where(eq(resources.id, done.errorResourceId!)),
        )
        const archive = unzipSync((yield* storage.getObject(report!.objectKey))!)
        const failed = strFromU8(archive['xl/worksheets/sheet1.xml']!)
        expect(failed).toContain('mapped_invalid')
        expect(failed).toContain('示例乙')
        expect(failed).not.toContain('mapped_extra')
        expect(
          Object.values(archive)
            .map((data) => strFromU8(data))
            .join(''),
        ).not.toContain(IMPORT_PASSWORD)
      }),
    )
  })

  it('仅按已知唯一索引定位导入字段，忽略文案、未知约束和外键', () => {
    for (const [code, constraint, field] of [
      ['23505', 'user_email_uq', 'email'],
      ['23505', 'user_username_uq', 'username'],
      ['23505', 'other_email_uq', null],
      ['23503', 'user_email_uq', null],
    ] as const) {
      const error = mapPgError({ code, constraint })
      Object.assign(error, { why: 'constraint=user_email_uq', message: '邮箱已重复' })
      expect(importConflictField(error)).toBe(field)
    }
  })

  it('预检后邮箱和用户名被占用时，错误说明定位到原始行列且只提交成功行', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const rows = ['race_email', 'race_name', 'race_ok'].map(
          (name) =>
            `${name},导入测试,${name}@example.test,${IMPORT_PASSWORD},${hasDepartmentScope ? 'RD' : ''},,active`,
        )
        const csv = new TextEncoder().encode([USER_IMPORT_HEADERS.join(','), ...rows].join('\n'))
        const { job } = yield* uploadAndCreateJob('race.csv', csv, 'text/csv')
        expect(job.validatedRows).toBe(3)
        yield* db.use((d) =>
          d
            .insert(users)
            .values({ username: 'race_name', name: '先写入', email: 'race_email@example.test' }),
        )

        expect(yield* runStage(job.id, 'commit')).toMatchObject({ outcome: 'report' })
        expect(yield* runStage(job.id, 'report')).toMatchObject({
          outcome: 'partial_failed',
          successRows: 1,
          failedRows: 2,
        })
        const [state] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(state).toMatchObject({ successRows: 1, failedRows: 2 })
        const issues = yield* listImportIssues({ id: job.id, page: 1, pageSize: 10 })
        expect(issues.items).toMatchObject([
          { rowNumber: 2, field: 'email' },
          { rowNumber: 3, field: 'username' },
        ])
        expect(state?.reportStatus).toBe('succeeded')
      }),
    )
  })

  it('全量拒绝的报告包含两张表，错位和超长记录仅在错误说明中定位，初始密码不可见', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const content = [
          USER_IMPORT_HEADERS.join(','),
          `bad_mail,姓名,invalid,${IMPORT_PASSWORD},,,active`,
          `misaligned,"${IMPORT_PASSWORD}
换行"`,
          `oversized,${'宽'.repeat(32768)},,${IMPORT_PASSWORD},,,active`,
          `not_xml,无效字符\ufffe,invalid,${IMPORT_PASSWORD},,,active`,
          `not_xml2,无效字符\uffff,invalid,${IMPORT_PASSWORD},,,active`,
          `surrogate_example,姓名_xDbff_示例,invalid,${IMPORT_PASSWORD},,,active`,
        ].join('\n')
        const source = yield* uploadForValidation('report.csv', Buffer.from(content), 'text/csv')
        const { id } = yield* preflightImport(source)
        expect(yield* runStage(id, 'preflight')).toMatchObject({ outcome: 'report' })
        expect(yield* runStage(id, 'commit')).toMatchObject({ outcome: 'skipped' })
        expect(yield* runStage(id, 'report')).toMatchObject({
          outcome: 'failed',
          failedRows: 6,
          successRows: 0,
        })
        const job = yield* getImportJobById(id)
        expect(job.reportStatus).toBe('succeeded')
        const [resource] = yield* db.use((d) =>
          d.select().from(resources).where(eq(resources.id, job.errorResourceId!)),
        )
        const bytes = yield* storage.getObject(resource!.objectKey)
        const archive = unzipSync(bytes!)
        const workbook = strFromU8(archive['xl/workbook.xml']!)
        expect(workbook).toMatch(/name="失败行".*name="错误说明"/s)
        const failed = strFromU8(archive['xl/worksheets/sheet1.xml']!)
        const issues = strFromU8(archive['xl/worksheets/sheet2.xml']!)
        expect(failed).toContain('bad_mail')
        expect(failed).not.toContain('misaligned')
        expect(failed).not.toContain('oversized')
        expect(failed).not.toContain('not_xml')
        expect(failed).not.toContain('surrogate_example')
        expect(issues.match(/<row /g)).toHaveLength(7)
        expect(issues).toMatch(/r="B7"[^>]*>.*?>8<\/t>/s)
        expect(issues).toContain('COLUMN_COUNT')
        expect(issues).toMatch(/r="B4"[^>]*>.*?>5<\/t>/s)
        const xml = Object.entries(archive)
          .filter(([key]) => key.endsWith('.xml'))
          .map(([, data]) => strFromU8(data))
          .join('')
        expect(xml).not.toContain(IMPORT_PASSWORD)
        expect(xml).not.toContain('宽'.repeat(100))
      }),
    )
  })

  it('瞬时报告故障独立重试，确定性失败保留统计和分页问题', async () => {
    const { inbox } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const csv = Buffer.concat([buildValidCsv('missing_report'), Buffer.from('\ninvalid,,,,,,')])
        const { job } = yield* uploadAndCreateJob('failed.csv', csv, 'text/csv')
        yield* runStage(job.id, 'commit')
        const stage = vi.fn<typeof storage.stage>(() => appError('INTERNAL_SERVER_ERROR'))
        const attempt = runStage(job.id, 'report').pipe(
          Effect.provideService(StorageService, { ...storage, stage }),
          Effect.flip,
        )
        yield* attempt
        expect(yield* getImportJobById(job.id)).toMatchObject({
          stage: 'report',
          status: 'pending',
          successRows: 1,
          failedRows: 1,
        })
        expect(yield* runStage(job.id, 'commit')).toMatchObject({ outcome: 'skipped' })
        stage.mockImplementation(() =>
          appError('INTERNAL_SERVER_ERROR', undefined, { retryable: false }),
        )
        yield* attempt
        expect(yield* getImportJobById(job.id)).toMatchObject({
          status: 'partial_failed',
          stage: 'done',
          reportStatus: 'failed',
          errorResourceId: null,
          successRows: 1,
          failedRows: 1,
          attempts: 2,
        })
        expect(
          (yield* listImportIssues({ id: job.id, page: 1, pageSize: 1 })).pagination.total,
        ).toBe(1)
        expect(yield* db.use((d) => d.$count(users, eq(users.username, 'missing_report')))).toBe(1)
      }),
    )
    expect(inbox).toHaveLength(1)
    expect(inbox[0]!.content).toContain('报告生成失败')
  })

  const PERSISTED_BEFORE_FAILURE_CASE = '成功行在报告处理失败前已持久化，停用角色对应行不写入'
  effectItWithDepartments(PERSISTED_BEFORE_FAILURE_CASE, () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const csv = new TextEncoder().encode(
            [
              USER_IMPORT_HEADERS.join(','),
              `progress_ok,导入测试用户,progress_ok@verluma.dev,${IMPORT_PASSWORD},RD,,active`,
              `progress_reject,导入测试用户,progress_reject@verluma.dev,${IMPORT_PASSWORD},RD,member,active`,
            ].join('\n'),
          )
          const { job } = yield* uploadAndCreateJob('progress.csv', csv, 'text/csv')
          assert.strictEqual(job.validatedRows, 2)
          yield* db.use((d) =>
            d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, SEED_IDS.roleMember)),
          )
          const storage = yield* StorageService
          const uploaded = vi.fn<typeof storage.stage>(() =>
            Effect.die(new Error('模拟错误报告处理失败')),
          )
          yield* runStage(job.id, 'commit')
          const exit = yield* Effect.exit(runStage(job.id, 'report')).pipe(
            Effect.provideService(
              StorageService,
              StorageService.of({ ...storage, stage: uploaded }),
            ),
          )
          assert.isTrue(Exit.isFailure(exit))
          assert.lengthOf(uploaded.mock.calls, 1)

          const [state] = yield* db.use((d) =>
            d.select().from(importJobs).where(eq(importJobs.id, job.id)),
          )
          assert.strictEqual(state?.reportStatus, 'failed')
          assert.strictEqual(state?.successRows, 1)
          const [created] = yield* db.use((d) =>
            d.select().from(users).where(eq(users.username, 'progress_ok')),
          )
          assert.isDefined(created)
          const [rejected] = yield* db.use((d) =>
            d.select().from(users).where(eq(users.username, 'progress_reject')),
          )
          assert.isUndefined(rejected)
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

  for (const deleteFails of [false, true]) {
    if (!hasDepartmentScope) {
      continue
    }
    effectIt.effect(
      deleteFails ? '导入报告回写失败且彻底删除失败时入队' : '导入报告回写失败时彻底删除对象版本',
      () =>
        harness
          .runInRollbackTx(() =>
            Effect.gen(function* () {
              const db = yield* DbService
              const storage = yield* StorageService
              const inbox = yield* InboxService
              const csv = new TextEncoder().encode(
                `${new TextDecoder().decode(buildValidCsv('compensation_ok'))}\ninvalid_row,,,,,,`,
              )
              const { job } = yield* uploadAndCreateJob('compensation.csv', csv, 'text/csv')
              const deleteObject = vi.fn<typeof storage.deleteObject>((key, options) =>
                deleteFails && key.startsWith('imports/reports/')
                  ? appError('INTERNAL_SERVER_ERROR')
                  : storage.deleteObject(key, options),
              )
              const error = appError('INTERNAL_SERVER_ERROR', undefined, {
                retryable: false,
                why: '模拟导入报告回写回滚',
              })
              yield* runStage(job.id, 'commit')
              const exit = yield* runStage(job.id, 'report').pipe(
                Effect.provideService(StorageService, { ...storage, deleteObject }),
                Effect.provideService(InboxService, {
                  deliver: (input) =>
                    input.meta?.['errorResourceId'] ? error : inbox.deliver(input),
                }),
                Effect.exit,
              )
              assert.propertyVal(squashFailure(exit), 'code', 'INTERNAL_SERVER_ERROR')
              const reportDeletes = deleteObject.mock.calls.filter(([key]) =>
                key.startsWith('imports/reports/'),
              )
              const objectKey = reportDeletes[0]?.[0] ?? ''
              assert.match(objectKey, /^imports\/reports\//)
              assert.deepEqual(reportDeletes, [[objectKey, { purgeVersions: true }]])
              const [state] = yield* db.use((d) =>
                d.select().from(importJobs).where(eq(importJobs.id, job.id)),
              )
              assert.strictEqual(state?.reportStatus, 'failed')
              assert.strictEqual(state?.successRows, 1)
              assert.isNull(state?.errorResourceId)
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

  for (const stage of ['preflight', 'report'] as const) {
    effectIt.effect('接管清理后旧上传迟到，回收旧键且保留新执行产物 ' + stage, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const hatchet = yield* HatchetService
        const body =
          stage === 'preflight'
            ? buildValidCsv('orphan_preflight')
            : Buffer.from([USER_IMPORT_HEADERS.join(','), 'invalid,,,,,,'].join('\n'))
        const { id } = yield* preflightImport(
          yield* uploadForValidation('stale.csv', body, 'text/csv'),
        )
        if (stage === 'report') {
          assert.equal((yield* runStage(id, 'preflight')).outcome, 'report')
        }
        const uploading = yield* Deferred.make<string>()
        const resume = yield* Deferred.make<void>()
        // 先让旧执行停在对象上传前。此时任务已领取且私有键已在数据库中登记。
        const old = yield* Effect.forkChild(
          runStage(id, stage).pipe(
            Effect.provideService(StorageService, {
              ...storage,
              stage: (req) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(uploading, req.objectKey)
                  yield* Deferred.await(resume)
                  return yield* storage.stage(req)
                }),
              deleteObject: (key, opts) =>
                stage === 'report'
                  ? appError('INTERNAL_SERVER_ERROR')
                  : storage.deleteObject(key, opts),
            }),
          ),
        )
        const oldKey = yield* Deferred.await(uploading)
        const [stalled] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, id)),
        )
        const inQueue = db.use((d) =>
          d.$count(storageDeleteQueue, eq(storageDeleteQueue.objectKey, oldKey)),
        )
        yield* reconcileImportAttempt(stalled!, yield* currentInstant).pipe(
          Effect.provideService(HatchetService, {
            ...hatchet,
            runState: () => Effect.succeed('finished'),
          }),
        )
        assert.equal(yield* inQueue, 1)
        yield* collectStaleStorageObjects()
        assert.equal(yield* inQueue, 0)
        yield* runStage(id, stage)
        const [current] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, id)),
        )
        const publishedKey =
          stage === 'preflight'
            ? current!.snapshot!.objectKey
            : (yield* db.use((d) =>
                d.select().from(resources).where(eq(resources.id, current!.errorResourceId!)),
              ))[0]!.objectKey
        assert.notEqual(publishedKey, oldKey)
        yield* Deferred.succeed(resume, undefined)
        assert.equal((yield* Fiber.join(old)).outcome, 'skipped')
        if (stage === 'report') {
          assert.equal(yield* inQueue, 1)
          assert.isNotNull(yield* storage.headObject(oldKey))
          yield* collectStaleStorageObjects()
        }
        assert.equal(yield* inQueue, 0)
        assert.isNull(yield* storage.headObject(oldKey))
        assert.isNotNull(yield* storage.headObject(publishedKey))
        assert.equal(
          (yield* getImportJobById(id)).stage,
          stage === 'preflight' ? 'confirmation' : 'done',
        )
      }).pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
    )
  }

  it('上传预签名核对 CSV 和 XLSX 同时落盘的输入份数，预检时重新检查收紧的预算', async () => {
    const amount = 48 * 1024 * 1024
    const config = { ...deploymentBudget(), maxInputBytes: amount, maxTempBytes: amount }
    try {
      vi.stubEnv('VERLUMA_TRANSFER_BUDGET', JSON.stringify(config))
      await runScenario(undefined, () =>
        Effect.gen(function* () {
          const storage = yield* StorageService
          const sign = vi.fn<typeof storage.presignUpload>(storage.presignUpload)
          const head = vi.fn<typeof storage.headObject>(storage.headObject)
          for (const [filename, cap] of [
            ['users.csv', amount],
            ['users.xlsx', amount / 2],
          ] as const) {
            const upload = (sizeBytes: number) =>
              presignImportUpload({
                jobType: 'users',
                filename,
                sizeBytes,
                mimeType: 'application/octet-stream',
              }).pipe(Effect.provideService(StorageService, { ...storage, presignUpload: sign }))
            const { objectKey } = yield* upload(cap)
            expect(sign).toHaveBeenLastCalledWith(
              expect.objectContaining({ sizeBytes: cap, maxSizeBytes: cap }),
            )
            assert.equal((yield* Effect.flip(upload(cap + 1))).code, 'UNPROCESSABLE_ENTITY')
            vi.stubEnv(
              'VERLUMA_TRANSFER_BUDGET',
              JSON.stringify({ ...config, maxInputBytes: cap - 1 }),
            )
            const rejected = yield* preflightImport({
              jobType: 'users',
              originalFilename: filename,
              sourceObjectKey: objectKey,
            }).pipe(
              Effect.provideService(StorageService, { ...storage, headObject: head }),
              Effect.flip,
            )
            assert.equal(rejected.code, 'UNPROCESSABLE_ENTITY')
            vi.stubEnv('VERLUMA_TRANSFER_BUDGET', JSON.stringify(config))
          }
          expect(sign).toHaveBeenCalledTimes(2)
          expect(head).not.toHaveBeenCalled()
        }),
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each(['csv', 'xlsx'] as const)(
    '%s 失败报告超出真实输出预算时不发布部分报告，仍可分页查询问题',
    async (format) => {
      await runScenario(undefined, () =>
        Effect.gen(function* () {
          const storage = yield* StorageService
          const db = yield* DbService
          const created = yield* writeSpreadsheet({
            format,
            policy: yield* transferPolicy('imports'),
            objectKey: 'imports/test/' + randomUUID(),
            sheets: [
              {
                name: 'users',
                headers: USER_IMPORT_HEADERS,
                rows: [['bad_mail', '示例', 'invalid', IMPORT_PASSWORD, '', '', 'active']],
              },
            ],
          })
          const body = yield* storage.getObject(created.objectKey)
          const source = yield* uploadForValidation(
            'budget.' + format,
            body!,
            'application/octet-stream',
          )
          const budget = { ...deploymentBudget(), maxOutputBytes: 128 }
          yield* Effect.acquireUseRelease(
            Effect.sync(() => vi.stubEnv('VERLUMA_TRANSFER_BUDGET', JSON.stringify(budget))),
            () =>
              Effect.gen(function* () {
                const { id } = yield* preflightImport(source)
                expect(yield* runStage(id, 'preflight')).toMatchObject({ outcome: 'report' })
                const stage = vi.fn<typeof storage.stage>(storage.stage)
                const error = yield* runStage(id, 'report').pipe(
                  Effect.provideService(StorageService, { ...storage, stage }),
                  Effect.flip,
                )
                assert.equal(error.code, 'INTERNAL_SERVER_ERROR')
                expect(stage).toHaveBeenCalledExactlyOnceWith(
                  expect.objectContaining({ maxBytes: 128 }),
                )
                const key = stage.mock.calls[0]![0].objectKey
                expect(yield* storage.headObject(key)).toBeNull()
                expect(
                  yield* db.use((d) => d.$count(resources, eq(resources.objectKey, key))),
                ).toBe(0)
                expect(yield* getImportJobById(id)).toMatchObject({
                  stage: 'done',
                  failedRows: 1,
                  successRows: 0,
                  reportStatus: 'failed',
                  errorResourceId: null,
                })
                expect(
                  (yield* listImportIssues({ id, page: 1, pageSize: 10 })).items,
                ).toMatchObject([{ field: 'email', rowNumber: 2 }])
                expect(yield* runStage(id, 'report')).toMatchObject({ outcome: 'skipped' })
              }),
            () => Effect.sync(() => vi.unstubAllEnvs()),
          )
        }),
      )
    },
  )

  effectIt.effect('缓存命中的模板字节由调用者独占，修改后不污染下次下载', () =>
    Effect.gen(function* () {
      const template = buildImportTemplate('csv', yield* transferPolicy('imports'))
      const original = yield* template
      const second = yield* template
      second.fill(0)
      assert.deepEqual(yield* template, original)
    }).pipe(Effect.provide(csvLayer)),
  )

  it('排队后启用双因素认证要求，预检不再读取未绑定账号的源文件', async () => {
    const env = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const storage = yield* StorageService
        const downloadTo = vi.fn<typeof storage.downloadTo>(storage.downloadTo)
        const { id } = yield* preflightImport(
          yield* uploadForValidation('enroll.csv', buildValidCsv('enroll_required'), 'text/csv'),
        )
        const denied = yield* runStage(id, 'preflight').pipe(
          Effect.provide(EnvService.layer({ ...env, NODE_ENV: 'test', AUTH_2FA_POLICY: 'all' })),
          Effect.provideService(StorageService, { ...storage, downloadTo }),
          Effect.flip,
        )
        expect(denied).toMatchObject({ code: 'TWO_FACTOR_REQUIRED' })
        expect(downloadTo).not.toHaveBeenCalled()
      }),
    )
  })

  it('导入读取权限撤销后，旧会话无法从任务或资源入口重新签发报告', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const body = Buffer.from([USER_IMPORT_HEADERS.join(','), 'invalid,,,,,,'].join('\n'))
        const { id } = yield* preflightImport(
          yield* uploadForValidation('revoked.csv', body, 'text/csv'),
        )
        yield* runStage(id, 'preflight')
        const byId = presignImportErrorReportDownload(id)
        assert.equal((yield* Effect.flip(byId)).code, 'STATE_TRANSITION_CONFLICT')
        yield* runStage(id, 'report')
        using query = vi.spyOn(harness.pg, 'query')
        const { resourceId } = yield* byId
        assert.lengthOf(
          query.mock.calls.filter(([text]) => /^select/i.test(text)),
          2,
        )
        yield* db.use((d) =>
          d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, adminActor.id)),
        )
        yield* db.use((d) =>
          d.update(roles).set({ permissions: [] }).where(eq(roles.id, SEED_IDS.roleSuperAdmin)),
        )
        const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
        for (const download of [byId, presignImportResourceDownload(resourceId)]) {
          const denied = yield* download.pipe(
            Effect.provideService(StorageService, { ...storage, presignDownload: sign }),
            Effect.flip,
          )
          assert.equal(denied.code, 'FORBIDDEN')
        }
        expect(sign).not.toHaveBeenCalled()
      }),
    )
  })

  it('无版本报告的两个下载入口签发前均核验对象长度和 ETag', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const body = Buffer.from([USER_IMPORT_HEADERS.join(','), 'invalid,,,,,,'].join('\n'))
        const { id } = yield* preflightImport(
          yield* uploadForValidation('sign.csv', body, 'text/csv'),
        )
        yield* runStage(id, 'preflight')
        yield* runStage(id, 'report')
        const resourceId = (yield* getImportJobById(id)).errorResourceId!
        const [file] = yield* db.use((d) =>
          d.select().from(resources).where(eq(resources.id, resourceId)),
        )
        assert.isNull(file!.versionId)
        const head = yield* storage.headObject(file!.objectKey)
        const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
        const byId = presignImportErrorReportDownload(id)
        const byResource = presignImportResourceDownload(resourceId)
        yield* byId
        for (const changed of [
          null,
          { ...head!, etag: null },
          { ...head!, etag: 'replaced' },
          { ...head!, contentLength: file!.sizeBytes + 1 },
        ]) {
          for (const download of [byId, byResource]) {
            const denied = yield* download.pipe(
              Effect.provideService(StorageService, {
                ...storage,
                headObject: () => Effect.succeed(changed),
                presignDownload: sign,
              }),
              Effect.flip,
            )
            assert.equal(denied.code, 'STATE_TRANSITION_CONFLICT')
          }
        }
        for (const etag of [null, '""', '   ', 'W/"weak"']) {
          yield* db.use((d) =>
            d.update(resources).set({ etag }).where(eq(resources.id, resourceId)),
          )
          const denied = yield* byResource.pipe(
            Effect.provideService(StorageService, { ...storage, presignDownload: sign }),
            Effect.flip,
          )
          assert.equal(denied.code, 'STATE_TRANSITION_CONFLICT')
        }
        expect(sign).not.toHaveBeenCalled()
      }).pipe(Effect.provide(storageLayerStub(undefined, { versioned: false }))),
    )
  })

  it.skipIf(!hasDepartmentScope)('提交后 SSE 中断不会再发导入失败通知', async () => {
    // 实际提交后由 db.withTransaction 隔离 hook 缺陷，回滚测试工具不执行该层隔离。
    const inbox: DeliveredUserNotification[] = []
    const sse = makeSseHarness({ failEvents: ['import.completed'] })
    await Effect.runPromise(
      Effect.gen(function* () {
        const { job } = yield* uploadAndCreateJob(
          'users.csv',
          buildValidCsv('terminal_service_ok'),
          'text/csv',
        )
        const exit = yield* Effect.exit(runStage(job.id, 'commit'))
        expect(Exit.isSuccess(exit)).toBe(true)

        const db = yield* DbService
        const [row] = yield* db.use((d) =>
          d.select({ status: importJobs.status }).from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(row?.status).toBe('succeeded')
      }).pipe(Effect.provide(buildTestLayer(inbox, sse))),
    )

    expect(inbox.some((item) => item.title === '异步导入失败')).toBe(false)
    expect(inbox.some((item) => item.title === '异步导入已完成')).toBe(true)
    expect(sse.events.some((event) => event.event === 'import.failed')).toBe(false)
  })

  effectIt.effect('终态明细仅保留当前问题行，重复巡检跳过已裁剪任务', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const old = now.subtract({ hours: 48 })
          const cutoff = now.subtract({ hours: 24 })
          const validationId = randomUUID()
          const [job] = yield* db.use((d) =>
            d
              .insert(importJobs)
              .values({
                ...moduleJobInput,
                status: 'partial_failed',
                completedAt: old,
                validationId,
              })
              .returning({ id: importJobs.id }),
          )
          const row = {
            jobId: job!.id,
            validationId,
            createdAt: old,
            sheet: '用户',
            line: 2,
            accepted: false,
            code: 'invalid',
          }
          yield* db.use((d) =>
            d.insert(importRecords).values([
              { ...row, ordinal: 1 },
              { ...row, ordinal: 2, accepted: true, code: null },
              { ...row, ordinal: 3, validationId: randomUUID() },
            ]),
          )
          assert.strictEqual(yield* pruneImportRecordsRepo(cutoff), 2)
          assert.strictEqual(yield* pruneImportRecordsRepo(cutoff), 0)
          assert.deepEqual(
            yield* db.use((d) =>
              d
                .select({ ordinal: importRecords.ordinal })
                .from(importRecords)
                .where(eq(importRecords.jobId, job!.id)),
            ),
            [{ ordinal: 1 }],
          )
          const [updated] = yield* db.use((d) =>
            d.select().from(importJobs).where(eq(importJobs.id, job!.id)),
          )
          assert.isOk(updated?.recordsPrunedAt)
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
          const objectKey = 'objects/import-retention-fixture'
          const [artifact] = yield* db.use((d) =>
            d
              .insert(resources)
              .values({
                objectKey,
                ownerId: moduleJobInput.ownerId,
                originalName: '产物.csv',
                mimeType: 'text/csv',
                sizeBytes: 12,
                purpose: 'import_error_report',
                status: 'uploaded',
              })
              .returning({ id: resources.id }),
          )
          const old = now.subtract({ hours: 91 * 24 })
          const cutoff = now.subtract({ hours: 90 * 24 })
          const [expired, current, running] = yield* db.use((d) =>
            d
              .insert(importJobs)
              .values([
                {
                  ...moduleJobInput,
                  status: 'partial_failed',
                  completedAt: old,
                  errorResourceId: artifact!.id,
                },
                { ...moduleJobInput, stage: 'done', status: 'succeeded', completedAt: cutoff },
                { ...moduleJobInput, status: 'running', stage: 'commit' },
              ])
              .returning({ id: importJobs.id }),
          )
          const orphanKey = 'imports/reports/' + randomUUID()
          const acceptedKey = 'imports/sources/' + randomUUID()
          yield* db.use((d) =>
            d.insert(importAttempts).values([
              {
                jobId: expired!.id,
                stage: 'report',
                runId: 'abandoned',
                queuedAt: old,
                endedAt: old,
                objectKey: orphanKey,
                errorCode: 'SCHEDULER_FINISHED',
              },
              {
                jobId: expired!.id,
                stage: 'preflight',
                runId: 'successful',
                queuedAt: old,
                endedAt: old,
                objectKey: acceptedKey,
              },
            ]),
          )
          const task = createTasks()[4]
          assert.strictEqual(task.name, 'system.imports.cleanup-expired-jobs')
          assert.deepEqual(task.onCrons, ['30 3 * * *'])
          const context = {
            runId: 'retention-run',
            taskName: task.name,
            attempt: 1,
            traceId: 'retention-trace',
            signal: new AbortController().signal,
          }
          assert.deepEqual(yield* task.execute({}, context), { importJobs: 1 })
          const remaining = yield* db.use((d) => d.select({ id: importJobs.id }).from(importJobs))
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
          assert.equal(
            yield* db.use((d) =>
              d.$count(storageDeleteQueue, eq(storageDeleteQueue.objectKey, orphanKey)),
            ),
            1,
          )
          assert.equal(
            yield* db.use((d) =>
              d.$count(storageDeleteQueue, eq(storageDeleteQueue.objectKey, acceptedKey)),
            ),
            0,
          )
          assert.deepEqual(yield* task.execute({}, context), { importJobs: 0 })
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
            d.insert(importJobs).values([
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'partial_failed',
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
                status: 'partial_failed',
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
                status: 'partial_failed',
                completedAt: at(4_000),
                createdAt: at(4_000),
              },
              {
                ...moduleJobInput,
                stage: 'done',
                status: 'partial_failed',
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
          const source = 'import'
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

describe.skipIf(!pgUrl)('PostgreSQL 多连接导入', () => {
  effectIt.effect('两个数据库连接争抢、接管和取消同一预检，各阶段只有当前执行能提交', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const hatchet = yield* HatchetService
      const ownerId = randomUUID()
      const id = randomUUID()
      const now = yield* currentInstant
      const firstKey = 'imports/sources/' + randomUUID()
      const secondKey = 'imports/sources/' + randomUUID()
      const policy = yield* transferPolicy('imports')
      const actor = { ...adminActor, id: ownerId }
      yield* Effect.acquireUseRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(users).values({ id: ownerId, username: ownerId, name: '并发导入用例' }),
            )
            yield* db.use((d) =>
              d.insert(importJobs).values({
                ...moduleJobInput,
                id,
                ownerId,
                stage: 'preflight',
                policy,
                queuedAt: now,
                deadlineAt: now.add({ minutes: 5 }),
              }),
            )
          }),
        ),
        () =>
          Effect.gen(function* () {
            const raced = yield* whileWriterHoldsLock(
              claimImportJobAtomicRepo(id, 'preflight', 'run-a', firstKey),
              claimImportJobAtomicRepo(id, 'preflight', 'run-b', secondKey),
            )
            assert.isNull(raced)
            const [first] = yield* db.use((d) =>
              d.select().from(importJobs).where(eq(importJobs.id, id)),
            )
            assert.equal(first!.runId, 'run-a')
            assert.equal(first!.attempts, 1)
            assert.strictEqual(yield* reconcileImportAttempt(first!, now), 0)
            const recover = reconcileImportAttempt(first!, now).pipe(
              Effect.provideService(HatchetService, {
                ...hatchet,
                runState: () => Effect.succeed('finished'),
              }),
            )
            assert.strictEqual(yield* whileWriterHoldsLock(recover, recover), 0)
            const intents = yield* db.use((d) =>
              d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, id)),
            )
            assert.lengthOf(intents, 1)
            const current = yield* claimImportJobAtomicRepo(id, 'preflight', 'run-c', secondKey)
            assert.isNotNull(current)
            assert.notEqual(first!.attemptId, current!.attemptId)
            assert.equal(current!.attempts, 2)
            assert.equal(
              (yield* Effect.flip(lockActiveImportRepo(first!))).code,
              'STATE_TRANSITION_CONFLICT',
            )
            const obsolete = yield* whileWriterHoldsLock(
              cancelImport(id),
              Effect.flip(lockActiveImportRepo(current!)),
            )
            assert.equal(obsolete.code, 'STATE_TRANSITION_CONFLICT')
            assert.isNull(yield* claimImportJobAtomicRepo(id, 'preflight', 'run-d', 'ignored'))
            assert.equal((yield* getImportJobById(id)).stage, 'cancelled')
            const queued = yield* db.use((d) =>
              d
                .select()
                .from(storageDeleteQueue)
                .where(inArray(storageDeleteQueue.objectKey, [firstKey, secondKey])),
            )
            assert.sameMembers(
              queued.map((row) => row.objectKey),
              [firstKey, secondKey],
            )
          }).pipe(Effect.provideService(CurrentActor, actor)),
        () =>
          db
            .withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) => d.delete(outboxEvents).where(eq(outboxEvents.subjectId, id)))
                yield* db.use((d) =>
                  d
                    .delete(storageDeleteQueue)
                    .where(inArray(storageDeleteQueue.objectKey, [firstKey, secondKey])),
                )
                yield* db.use((d) => d.delete(users).where(eq(users.id, ownerId)))
              }),
            )
            .pipe(Effect.orDie),
      )
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DbService.layerPostgres(pgUrl!, { max: 2 }),
          CsvService.layer,
          auditLayerStub(),
          hatchetLayerStub(),
          storageLayerStub(),
          makeSseHarness().layer,
          Layer.succeed(CurrentRequestContext, requestContext),
        ),
      ),
    ),
  )
  effectIt.effect('预检后另一连接抢占邮箱，实际写入等待提交后定位邮箱冲突', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const id = randomUUID()
      const username = randomUUID().replaceAll('-', '')
      const email = `${username}@example.test`
      assert.isEmpty(yield* findExistingImportUsersRepo([username], [email]))
      const provisioning = yield* prepareUserProvisioning({
        username,
        email,
        password: IMPORT_PASSWORD,
      })
      const insert = insertImportedUserRepo({
        provisioning,
        name: '导入测试',
        status: 'active',
        departmentId: null,
        grants: [],
      })
      const error = yield* whileWriterHoldsLock(
        db.use((d) => d.insert(users).values({ id, username: id, name: '抢先写入', email })),
        Effect.flip(db.withTransaction(insert)),
      ).pipe(
        Effect.ensuring(db.use((d) => d.delete(users).where(eq(users.id, id))).pipe(Effect.orDie)),
      )
      assert.include(error, { code: 'UNIQUE_VIOLATION', status: 409 })
      assert.strictEqual(importConflictField(error), 'email')
      assert.notInclude(Cause.pretty(Cause.fail(error)), email)
      assert.isEmpty(yield* findExistingImportUsersRepo([username], [email]))
    }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!, { max: 2 }))),
  )
})
