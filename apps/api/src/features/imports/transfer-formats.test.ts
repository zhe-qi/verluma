// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的生成器中。
import { randomUUID } from 'node:crypto'

import { it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, expect } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { StorageService } from '#infra/storage.layer'
import { CsvService } from '#infra/table-capabilities'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { hasDepartmentScope, moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, hatchetLayerStub, storageLayerStub } from '#testing/stubs/index'
import { USER_IMPORT_HEADERS } from '@verluma/contract'
import { exportJobs, importJobs, outboxEvents, resources } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import {
  listExportFormats,
  createExportJob,
  executeExportJob,
  getExportJobById,
  presignExportDownload,
  proposalExports,
} from '../exports/service.ts'
import { createImportSourceTicketRepo } from './repo.ts'
import {
  listImportFormats,
  confirmImport,
  downloadImportTemplate,
  getImportJobById,
  preflightImport,
  presignImportErrorReportDownload,
  presignImportUpload,
} from './service.ts'
import { executeImportJob } from './tasks.ts'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@example.test',
  name: '测试管理员',
  departmentId: SEED_IDS.deptHq,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}
let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness({ rollbackIsolationLevel: 'repeatable read' })
  await seedDatabase(drizzle({ client: harness.pg }))
})
afterAll(async () => harness.close())

function services() {
  return Layer.mergeAll(
    harness.dbLayer,
    auditLayerStub(),
    AuthzService.layer,
    CsvService.layer,
    storageLayerStub(),
    hatchetLayerStub(),
    SseHubService.layer(),
    Layer.succeed(CurrentActor, actor),
    Layer.succeed(CurrentRequestContext, {
      user: actor,
      traceId: 'formats',
      sessionId: 'formats',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
    }),
  )
}

const upload = Effect.fnUntraced(function* (row: string) {
  const body = Buffer.from(USER_IMPORT_HEADERS.join(',') + '\n' + row)
  const mimeType = 'text/csv'
  const originalFilename = 'users.CSV'
  const { objectKey } = yield* (yield* StorageService).putObject({
    prefix: 'imports/sources',
    mimeType,
    body,
  })
  yield* createImportSourceTicketRepo({
    objectKey,
    originalName: originalFilename,
    mimeType,
    sizeBytes: body.length,
    ownerId: actor.id,
    departmentId: actor.departmentId,
  })
  return { jobType: 'users' as const, originalFilename, sourceObjectKey: objectKey }
})
function stage(id: string, phase: 'preflight' | 'commit' | 'report') {
  return executeImportJob(phase, { importJobId: id, protocolVersion: 1 }, randomUUID())
}

it.effect('两个格式目录均实时反映四种组件组合', () =>
  Effect.gen(function* () {
    const runtime = yield* CsvService
    for (const formats of [[], ['csv'], ['xlsx'], ['csv', 'xlsx']] as const) {
      runtime.formats = formats
      expect(yield* listImportFormats()).toEqual({ formats })
      expect(yield* listExportFormats()).toEqual({ formats })
    }
  }).pipe(Effect.provide(services())),
)

it.effect.skipIf(!moduleAvailable('csv'))(
  '组件关闭后拒绝新上传、缓存模板、已签发凭证和提案，不留任务与投递',
  () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const runtime = yield* CsvService
          runtime.formats = ['csv']
          const template = downloadImportTemplate({ jobType: 'users', format: 'csv' })
          expect((yield* template).filename).toMatch(/\.csv$/)
          const input = yield* upload('invalid')
          runtime.formats = ['xlsx']
          const db = yield* DbService
          const counts = Effect.all([
            db.use((d) => d.$count(importJobs)),
            db.use((d) => d.$count(exportJobs)),
            db.use((d) => d.$count(resources)),
            db.use((d) => d.$count(outboxEvents)),
          ])
          const before = yield* counts
          expect(
            (yield* Effect.flip(
              presignImportUpload({
                jobType: 'users',
                filename: 'users.CSV',
                sizeBytes: 10,
                mimeType: 'text/csv',
              }),
            )).code,
          ).toBe('UNPROCESSABLE_ENTITY')
          expect((yield* Effect.flip(template)).code).toBe('UNPROCESSABLE_ENTITY')
          expect((yield* Effect.flip(preflightImport(input))).code).toBe('UNPROCESSABLE_ENTITY')
          expect(
            (yield* Effect.flip(createExportJob({ jobType: 'dicts', format: 'csv' }))).code,
          ).toBe('UNPROCESSABLE_ENTITY')
          expect(
            (yield* Effect.flip(
              proposalExports.accept({ status: 'active', keyword: '', digest: 'test' }),
            )).code,
          ).toBe('UNPROCESSABLE_ENTITY')
          expect(yield* counts).toEqual(before)
          runtime.formats = ['csv']
          expect((yield* preflightImport(input)).stage).toBe('preflight')
        }),
      )
      .pipe(Effect.provide(services())),
)

it.effect.skipIf(!moduleAvailable('csv'))(
  '仅 CSV 时按受理时的格式生成脱敏报告，组件关闭后仍可下载报告和导出文件',
  () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const runtime = yield* CsvService
          runtime.formats = ['csv']
          const { id } = yield* preflightImport(
            yield* upload('bad_mail,示例,invalid,PrivatePassword#123,,,active'),
          )
          yield* stage(id, 'preflight')
          runtime.formats = ['csv', 'xlsx']
          yield* stage(id, 'report')
          const job = yield* getImportJobById(id)
          const [resource] = yield* (yield* DbService).use((d) =>
            d.select().from(resources).where(eq(resources.id, job.errorResourceId!)),
          )
          expect(resource?.mimeType).toBe('text/csv')
          const body = yield* (yield* StorageService).getObject(resource!.objectKey)
          const csv = new TextDecoder().decode(body!)
          expect(csv).toContain('原始行号')
          expect(csv).toContain('邮箱')
          expect(csv).not.toContain('PrivatePassword')
          expect(csv).not.toContain('bad_mail')
          const result = yield* createExportJob({ jobType: 'dicts', format: 'csv' })
          yield* executeExportJob({ exportJobId: result.id, protocolVersion: 1 }, 'test')
          runtime.formats = []
          expect((yield* presignImportErrorReportDownload(id)).filename).toMatch(/\.csv$/)
          expect((yield* presignExportDownload(result.id)).filename).toMatch(/\.csv$/)
        }),
      )
      .pipe(Effect.provide(services())),
)

it.effect.skipIf(!moduleAvailable('csv'))(
  '预检后关闭原格式时拒绝确认，已排队的导出不会改格式执行',
  () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const runtime = yield* CsvService
          runtime.formats = ['csv']
          const { id } = yield* preflightImport(
            yield* upload(
              'test_format,示例,,ValidPassword#123,' +
                (hasDepartmentScope ? 'RD' : '') +
                ',,active',
            ),
          )
          yield* stage(id, 'preflight')
          const preview = yield* getImportJobById(id)
          expect(preview.stage).toBe('confirmation')
          const result = yield* createExportJob({ jobType: 'dicts', format: 'csv' })
          runtime.formats = ['xlsx']
          const submit = confirmImport({
            id,
            validationId: preview.validationId!,
            confirmedRows: 1,
          })
          expect((yield* Effect.flip(submit)).code).toBe('UNPROCESSABLE_ENTITY')
          expect((yield* getImportJobById(id)).stage).toBe('confirmation')
          runtime.formats = ['csv']
          yield* submit
          runtime.formats = ['xlsx']
          expect((yield* Effect.flip(stage(id, 'commit'))).code).toBe('UNPROCESSABLE_ENTITY')
          expect(yield* getImportJobById(id)).toMatchObject({
            checkpoint: 0,
            successRows: 0,
            status: 'pending',
            attempts: 0,
          })
          expect(
            (yield* Effect.flip(
              executeExportJob({ exportJobId: result.id, protocolVersion: 1 }, 'test'),
            )).code,
          ).toBe('UNPROCESSABLE_ENTITY')
          expect(yield* getExportJobById(result.id)).toMatchObject({
            format: 'csv',
            resourceId: null,
            status: 'pending',
            attempts: 0,
          })
          runtime.formats = ['csv']
          expect(
            yield* executeExportJob({ exportJobId: result.id, protocolVersion: 1 }, 'restored'),
          ).toMatchObject({ outcome: 'succeeded' })
        }),
      )
      .pipe(Effect.provide(services())),
)

it.effect.skipIf(!moduleAvailable('excelize'))(
  '仅 XLSX 时使用原工作簿模板并生成同格式文件，禁止 CSV 模板及受控提案',
  () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const runtime = yield* CsvService
          runtime.formats = ['xlsx']
          const template = yield* downloadImportTemplate({ jobType: 'users', format: 'xlsx' })
          expect(template.filename).toMatch(/\.xlsx$/)
          expect(Buffer.from(template.contentBase64, 'base64').subarray(0, 2).toString()).toBe('PK')
          expect(
            (yield* Effect.flip(downloadImportTemplate({ jobType: 'users', format: 'csv' }))).code,
          ).toBe('UNPROCESSABLE_ENTITY')
          expect((yield* Effect.flip(proposalExports.requireCsv)).code).toBe('UNPROCESSABLE_ENTITY')
          const job = yield* createExportJob({ jobType: 'dicts', format: 'xlsx' })
          const result = yield* executeExportJob(
            { exportJobId: job.id, protocolVersion: 1 },
            'xlsx',
          )
          expect(result.outcome).toBe('succeeded')
          runtime.formats = []
          expect((yield* presignExportDownload(job.id)).filename).toMatch(/\.xlsx$/)
        }),
      )
      .pipe(Effect.provide(services())),
)
