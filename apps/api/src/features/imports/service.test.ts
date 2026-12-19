import { randomUUID } from 'node:crypto'

import { assert, it as effectIt } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Deferred, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService, mapPgError } from '#infra/db.layer'
import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import * as spreadsheet from '#infra/spreadsheet'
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
  claimImportJobAtomicRepo,
  createImportSourceTicketRepo,
  findExistingImportUsersRepo,
  importConflictField,
  insertImportedUserRepo,
} from './repo.ts'
import {
  createImportJob,
  executeImportJob,
  listImportJobs,
  presignImportUpload,
  reconcileStaleImportJobs,
  validateImportSource,
} from './service.ts'
import { createTasks } from './tasks.ts'

const EMPTY_CONFIRMATION = {
  validationId: '00000000-0000-4000-8000-000000000000',
  confirmedRows: 1,
}
const IMPORT_PASSWORD = 'ImportPass#123'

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
  roles: [{ id: SEED_IDS.roleMember, code: 'member', permissions: ['user:write'] }],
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
        .runInRollbackTx(() => build({ inbox, sse }))
        .pipe(Effect.provide(buildTestLayer(inbox, sse))) as Effect.Effect<void, E, never>,
    )
    return { inbox, sse }
  }

  effectIt.effect('列表只返回通过行数，区分旧任务缺失校验和通过零行', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const rows = yield* db.use((d) =>
            d
              .insert(importJobs)
              .values(
                [null, [], [1, 5]].map((accepted, index) => ({
                  ...moduleJobInput,
                  sourceObjectKey: 'test/list-' + index,
                  validation: accepted && { sha256: 'test', accepted, rejected: [] },
                })),
              )
              .returning({ id: importJobs.id }),
          )
          const page = yield* listImportJobs({
            page: 1,
            pageSize: 20,
            sortBy: 'createdAt',
            sortOrder: 'desc',
          })
          assert.deepStrictEqual(
            rows.map(({ id }) => page.items.find((item) => item.id === id)!.validatedRows),
            [undefined, 0, 2],
          )
        }),
      )
      .pipe(Effect.provide(buildTestLayer([], makeSseHarness()))),
  )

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

  function uploadAndCreateJob(filename: string, body: Uint8Array, mimeType: string) {
    return Effect.gen(function* () {
      const source = yield* uploadForValidation(filename, body, mimeType)
      const preview = yield* validateImportSource(source)
      const job = yield* createImportJob({
        ...source,
        validationId: preview.validationId,
        confirmedRows: preview.validatedRows,
      })
      return { job, objectKey: source.sourceObjectKey }
    })
  }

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
      const rejected = yield* createImportJob({
        ...EMPTY_CONFIRMATION,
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
      const rejected = yield* createImportJob({
        ...EMPTY_CONFIRMATION,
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

  effectIt.effect('巡检保留已消费凭证，仅按绑定的资源回收超时任务源文件', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const pending = yield* uploadAndCreateJob('pending.csv', buildValidCsv('pending'), 'text/csv')
      const stuck = yield* uploadAndCreateJob('stuck.csv', buildValidCsv('stuck'), 'text/csv')
      const orphan = yield* storage.putObject({
        mimeType: 'text/csv',
        body: buildValidCsv('orphan'),
      })
      yield* db.use((d) =>
        d.insert(resources).values({
          objectKey: orphan.objectKey,
          originalName: 'orphan.csv',
          mimeType: 'text/csv',
          sizeBytes: 10,
          ownerId: adminActor.id,
          purpose: 'import_source',
          status: 'uploaded',
          createdAt: Temporal.Instant.fromEpochMilliseconds(0),
        }),
      )
      yield* TestClock.adjust('1 second')
      const claimed = yield* claimImportJobAtomicRepo(stuck.job.id)
      assert.isString(claimed?.sourceResourceId)
      // 显式更新时间，避免测试时钟与数据库的自动更新时间混用。
      const updatedAt = claimed!.updatedAt.add({ milliseconds: 1 })
      const [updated] = yield* db.use((d) =>
        d
          .update(importJobs)
          .set({ sourceObjectKey: orphan.objectKey, updatedAt })
          .where(eq(importJobs.id, stuck.job.id))
          .returning({ updatedAt: importJobs.updatedAt }),
      )
      assert.deepEqual(updated?.updatedAt, updatedAt)
      yield* TestClock.adjust('16 minutes')
      const reconciled = yield* reconcileStaleImportJobs()
      assert.strictEqual(reconciled.failedStuckCount, 1)
      const [retired] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, claimed!.sourceResourceId!)),
      )
      assert.strictEqual(retired?.objectKey, stuck.objectKey)
      assert.instanceOf(retired?.deletedAt, Temporal.Instant)
      assert.isNotNull(yield* storage.headObject(pending.objectKey))
      assert.isNotNull(yield* storage.headObject(orphan.objectKey))
      assert.isNull(yield* storage.headObject(stuck.objectKey))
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
      const rejected = yield* createImportJob({
        ...EMPTY_CONFIRMATION,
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
      const preview = yield* validateImportSource(source)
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
      const create = createImportJob({
        ...source,
        validationId: preview.validationId,
        confirmedRows: preview.validatedRows,
      })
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

  it('伪造 .csv 后缀的二进制内容被拒绝，失败路径清理源对象并发送失败通知', async () => {
    const binary = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0x00, 0x01, 0x02, 0x03])
    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const source = yield* uploadForValidation('forged.csv', binary, 'text/csv')
        const preview = yield* Effect.flip(validateImportSource(source))
        expect(preview.code).toBe('UNPROCESSABLE_ENTITY')
        const objectKey = source.sourceObjectKey
        const db = yield* DbService
        const storage = yield* StorageService
        const head = yield* storage.headObject(objectKey)
        // 已排队的历史任务保留 Worker 内容校验与回收。
        const [ticket] = yield* db.use((d) =>
          d.select({ id: resources.id }).from(resources).where(eq(resources.objectKey, objectKey)),
        )
        const [job] = yield* db.use((d) =>
          d
            .insert(importJobs)
            .values({
              ...moduleJobInput,
              originalFilename: 'forged.csv',
              sourceObjectKey: objectKey,
              sourceResourceId: ticket!.id,
              sourceEtag: head!.etag ?? null,
              sourceVersionId: head!.versionId ?? null,
            })
            .returning(),
        )
        expect(job).toBeDefined()
        const exit = yield* Effect.exit(executeImportJob(job!.id))
        expect(squashFailure(exit)).toMatchObject({ code: 'UNPROCESSABLE_ENTITY' })

        expect(yield* storage.headObject(objectKey)).toBeNull()

        const [row] = yield* db.use((d) =>
          d
            .select({ status: importJobs.status, completedAt: importJobs.completedAt })
            .from(importJobs)
            .where(eq(importJobs.id, job!.id)),
        )
        expect(row?.status).toBe('failed')
        expect(row?.completedAt).toBeInstanceOf(Temporal.Instant)
      }),
    )

    expect(inbox.some((item) => item.title === '异步导入失败')).toBe(true)
    expect(sse.events.some((event) => event.event === 'import.failed')).toBe(true)
  })

  it('新校验覆盖旧结果、文件变化或确认行数不符时拒绝入队', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const source = yield* uploadForValidation(
          'replace.csv',
          buildValidCsv('first_user'),
          'text/csv',
        )
        const first = yield* validateImportSource(source)
        const second = yield* validateImportSource(source)
        const create = (validationId: string, confirmedRows = 1) =>
          createImportJob({
            ...source,
            validationId,
            confirmedRows,
          })
        expect((yield* Effect.flip(create(first.validationId))).status).toBe(422)
        expect((yield* Effect.flip(create(second.validationId, 2))).status).toBe(422)
        const storage = yield* StorageService
        yield* storage.putObject({
          objectKey: source.sourceObjectKey,
          mimeType: 'text/csv',
          body: buildValidCsv('other_user'),
        })
        expect((yield* Effect.flip(create(second.validationId))).status).toBe(422)
        const db = yield* DbService
        expect(
          yield* db.use((d) =>
            d
              .select()
              .from(importJobs)
              .where(eq(importJobs.sourceObjectKey, source.sourceObjectKey)),
          ),
        ).toHaveLength(0)
      }),
    )
  })

  it('未启用版本控制时拒绝预检后覆盖的导入源文件', async () => {
    await runScenario(undefined, () =>
      Effect.gen(function* () {
        const storage = yield* StorageService
        const { job, objectKey } = yield* uploadAndCreateJob(
          'original.csv',
          buildValidCsv('original'),
          'text/csv',
        )
        yield* storage.putObject({
          objectKey,
          mimeType: 'text/csv',
          body: buildValidCsv('replaced'),
        })
        const denied = yield* Effect.flip(executeImportJob(job.id))
        expect(denied.status).toBe(409)
        const db = yield* DbService
        const [current] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(current?.status).toBe('failed')
        expect(current?.completedAt).toBeInstanceOf(Temporal.Instant)
        const inserted = yield* db.use((d) =>
          d.select({ id: users.id }).from(users).where(eq(users.username, 'replaced')),
        )
        expect(inserted).toHaveLength(0)
      }).pipe(Effect.provide(storageLayerStub(undefined, { versioned: false }))),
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
        const getObject = vi.fn<typeof storage.getObject>((key, options) =>
          storage
            .getObject(key, options)
            .pipe(Effect.tap(() => (afterRead ? requirePasswordChange : Effect.void))),
        )
        if (!afterRead) {
          yield* requirePasswordChange
        }
        const rejected = yield* executeImportJob(job.id).pipe(
          Effect.provideService(StorageService, { ...storage, getObject }),
          Effect.flip,
        )
        expect(rejected.code).toBe('PASSWORD_CHANGE_REQUIRED')
        expect(getObject).toHaveBeenCalledTimes(afterRead ? 1 : 0)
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

  it.skipIf(!hasDepartmentScope)('带 BOM 的 CSV 和 XLSX 均可导入，重复任务跳过', async () => {
    const xlsxUsername = 'xlsx_service_ok'
    const xlsxBuffer = await spreadsheet.buildStyledXlsx({
      sheetName: 'users',
      headers: [...USER_IMPORT_HEADERS],
      rows: [
        [
          xlsxUsername,
          '表格集成用户',
          `${xlsxUsername}@verluma.dev`,
          IMPORT_PASSWORD,
          'RD',
          '',
          'active',
        ],
      ],
    })

    const { inbox, sse } = await runScenario(undefined, () =>
      Effect.gen(function* () {
        const csvCase = yield* uploadAndCreateJob(
          'users.csv',
          buildValidCsv('csv_service_ok'),
          'text/csv',
        )
        const db = yield* DbService
        const [intent] = yield* db.use((d) =>
          d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, csvCase.job.id)),
        )
        expect(intent).toMatchObject({
          taskName: 'system.import.process',
          input: { importJobId: csvCase.job.id },
          traceId: requestContext.traceId,
        })
        const task = createTasks()[0]
        const context = {
          runId: 'import-first',
          taskName: task.name,
          traceId: requestContext.traceId,
          attempt: 1,
          signal: new AbortController().signal,
        }
        const input = { ...intent!.input, outboxEventId: intent!.id }
        // 滚动升级时，Worker 也会收到旧生产者仅含业务 ID 的载荷。
        const csvOutcome = yield* task.execute(intent!.input, context)
        expect(yield* task.execute(input, { ...context, runId: 'import-duplicate' })).toMatchObject(
          { outcome: 'skipped' },
        )
        const imported = yield* db.use((d) =>
          d.select({ id: users.id }).from(users).where(eq(users.username, 'csv_service_ok')),
        )
        expect(imported).toHaveLength(1)
        expect(csvOutcome['outcome']).toBe('succeeded')
        expect(csvOutcome['successRows']).toBe(1)

        const xlsxCase = yield* uploadAndCreateJob(
          'users.xlsx',
          new Uint8Array(xlsxBuffer),
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        const xlsxOutcome = yield* executeImportJob(xlsxCase.job.id)
        expect(xlsxOutcome.outcome).toBe('succeeded')
        expect(xlsxOutcome.successRows).toBe(1)
      }),
    )

    expect(inbox.filter((item) => item.title === '异步导入已完成').length).toBe(2)
    expect(sse.events.filter((event) => event.event === 'import.completed').length).toBe(2)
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
    using report = vi.spyOn(spreadsheet, 'buildStyledXlsx')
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

        expect(yield* executeImportJob(job.id)).toMatchObject({
          outcome: 'partial_failed',
          successRows: 1,
          failedRows: 2,
        })
        const [state] = yield* db.use((d) =>
          d.select().from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(state).toMatchObject({ successRows: 1, failedRows: 2 })
        expect(report).toHaveBeenCalledTimes(1)
        const workbook = report.mock.calls[0]![0]
        expect(workbook.rows.map((row) => row[3])).toEqual(['', ''])
        expect(workbook.additionalSheets?.[0]?.rows.map((row) => row.slice(0, 2))).toEqual([
          ['2', '邮箱'],
          ['3', '用户名'],
        ])
      }),
    )
  })

  effectIt.effect('报告上传失败时保留成功行和准确统计，站内信说明失败行文件不可用', () => {
    const inbox: DeliveredUserNotification[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const storage = yield* StorageService
          const csv = Buffer.concat([
            buildValidCsv('missing_report'),
            Buffer.from('\ninvalid,,,,,,'),
          ])
          const { job, objectKey } = yield* uploadAndCreateJob('missing.csv', csv, 'text/csv')
          const result = yield* executeImportJob(job.id).pipe(
            Effect.provideService(StorageService, {
              ...storage,
              putObject: () => appError('INTERNAL_SERVER_ERROR'),
            }),
          )
          assert.deepEqual(result, {
            outcome: 'partial_failed',
            totalRows: 2,
            successRows: 1,
            failedRows: 1,
            errorResourceId: null,
          })
          assert.isNull(yield* storage.headObject(objectKey))
          const [state] = yield* db.use((d) =>
            d.select().from(importJobs).where(eq(importJobs.id, job.id)),
          )
          const reportError = '失败行文件生成失败，请联系管理员'
          assert.strictEqual(state?.errorMessage, reportError)
          assert.strictEqual(
            yield* db.use((d) => d.$count(users, eq(users.username, 'missing_report'))),
            1,
          )
          assert.lengthOf(inbox, 1)
          assert.include(inbox[0]!.content, reportError)
          assert.notInclude(inbox[0]!.content, '下载错误报告')
        }),
      )
      .pipe(Effect.provide(buildTestLayer(inbox, makeSseHarness())))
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
          const uploaded = vi.fn<typeof storage.putObject>(() =>
            Effect.die(new Error('模拟错误报告处理失败')),
          )
          const exit = yield* Effect.exit(executeImportJob(job.id)).pipe(
            Effect.provideService(
              StorageService,
              StorageService.of({ ...storage, putObject: uploaded }),
            ),
          )
          assert.isTrue(Exit.isFailure(exit))
          assert.lengthOf(uploaded.mock.calls, 1)

          const [state] = yield* db.use((d) =>
            d.select().from(importJobs).where(eq(importJobs.id, job.id)),
          )
          assert.strictEqual(state?.status, 'failed')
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
                why: '模拟导入报告回写回滚',
              })
              const exit = yield* executeImportJob(job.id).pipe(
                Effect.provideService(StorageService, { ...storage, deleteObject }),
                Effect.provideService(InboxService, {
                  deliver: (input) =>
                    input.meta?.['status'] === 'partial_failed' ? error : inbox.deliver(input),
                }),
                Effect.exit,
              )
              assert.strictEqual(squashFailure(exit), error)
              const reportDeletes = deleteObject.mock.calls.filter(([key]) =>
                key.startsWith('imports/reports/'),
              )
              const objectKey = reportDeletes[0]?.[0] ?? ''
              assert.match(objectKey, /^imports\/reports\//)
              assert.deepEqual(reportDeletes, [[objectKey, { purgeVersions: true }]])
              const [state] = yield* db.use((d) =>
                d.select().from(importJobs).where(eq(importJobs.id, job.id)),
              )
              assert.strictEqual(state?.status, 'failed')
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

  it.skipIf(!hasDepartmentScope)('提交后 SSE 中断不会再发导入失败通知', async () => {
    const { inbox, sse } = await runScenario({ failEvents: ['import.completed'] }, () =>
      Effect.gen(function* () {
        const { job } = yield* uploadAndCreateJob(
          'users.csv',
          buildValidCsv('terminal_service_ok'),
          'text/csv',
        )
        const exit = yield* Effect.exit(executeImportJob(job.id))
        // 成功通知已落库发送，但推送 Defect 使 Worker 以失败退出
        expect(Exit.isFailure(exit)).toBe(true)

        const db = yield* DbService
        const [row] = yield* db.use((d) =>
          d.select({ status: importJobs.status }).from(importJobs).where(eq(importJobs.id, job.id)),
        )
        expect(row?.status).toBe('succeeded')
      }),
    )

    expect(inbox.some((item) => item.title === '异步导入失败')).toBe(false)
    expect(inbox.some((item) => item.title === '异步导入已完成')).toBe(true)
    expect(sse.events.some((event) => event.event === 'import.failed')).toBe(false)
  })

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
                { ...moduleJobInput, status: 'succeeded', completedAt: cutoff },
                { ...moduleJobInput, status: 'running', completedAt: old },
              ])
              .returning({ id: importJobs.id }),
          )
          const [, , task] = createTasks()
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
              { ...moduleJobInput, status: 'partial_failed', createdAt: at(999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(1_000) },
              { ...moduleJobInput, status: 'partial_failed', createdAt: at(2_999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(3_000) },
              { ...moduleJobInput, status: 'running', createdAt: at(3_999) },
              { ...moduleJobInput, status: 'partial_failed', createdAt: at(4_000) },
              { ...moduleJobInput, status: 'partial_failed', createdAt: at(4_999) },
              { ...moduleJobInput, status: 'succeeded', createdAt: at(5_000) },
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
        roleIds: [],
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
