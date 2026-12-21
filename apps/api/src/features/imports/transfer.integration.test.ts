import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import process from 'node:process'
import { parseEnv as parseDotEnv } from 'node:util'

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { and, count, eq, isNotNull, like, sql } from 'drizzle-orm'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'
import { strFromU8, unzipSync } from 'fflate'
import { expect, it } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CsvService } from '#infra/csv'
import { DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { writeSpreadsheet } from '#infra/spreadsheet'
import { createStorageObjectKey, StorageService } from '#infra/storage.layer'
import { transferPolicy } from '#infra/transfer-policy'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { hasDepartmentScope } from '#testing/module-availability'
import { hatchetLayerStub } from '#testing/stubs/index'
import { accounts, resources, users } from '@verluma/db/schema'

import { USER_IMPORT_HEADERS } from './logic.ts'
import { createImportSourceTicketRepo } from './repo.ts'
import {
  cancelImport,
  confirmImport,
  getImportJobById,
  preflightImport,
  presignImportErrorReportDownload,
} from './service.ts'
import { executeImportJob } from './tasks.ts'

const url = process.env['VERLUMA_TEST_IMPORT_DATABASE_URL']
const endpoint = process.env['VERLUMA_TEST_TRANSFER_S3']
const rows = Number(process.env['VERLUMA_TEST_IMPORT_ROWS'] ?? 100)
const password = 'ImportPass#123'

// 只在独立迁移库运行。随机创建测试桶与合成主体，直接调用阶段处理器以分离调度耗时。
it.skipIf(!url || !endpoint).each(['csv', 'xlsx'] as const)(
  'PostgreSQL 与 S3 实测 %s 用户导入各阶段，10 万行及以上仅预检',
  async (format) => {
    expect([100, 1000, 100000, 1000000]).toContain(rows)
    const owner = randomUUID()
    const prefix = 'imp' + owner.replaceAll('-', '').slice(0, 9)
    const department = hasDepartmentScope ? prefix.toUpperCase() : ''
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
      name: '独立导入测试',
      email: null,
      departmentId: null,
      isSuperAdmin: true,
      isDisabled: false,
      dataScope: 'ALL',
      visibleDepartmentIds: [],
      roles: [],
    }
    const dbLayer = DbService.layerPostgres(url!)
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        dbLayer,
        CsvService.layer,
        StorageService.layerS3(env),
        hatchetLayerStub(),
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
    function* generate() {
      for (let i = 0; i < rows; i++) {
        yield [
          prefix + 'u' + i,
          '测试',
          '',
          password,
          department,
          '',
          i % 10 === 0 ? 'bad' : 'active',
        ]
      }
    }
    const measure = async <T>(stage: string, run: () => Promise<T>) => {
      const loop = monitorEventLoopDelay({ resolution: 10 })
      loop.enable()
      const start = performance.now()
      let ok = false
      try {
        const value = await run()
        ok = true
        return value
      } finally {
        loop.disable()
        const ms = Math.round(performance.now() - start)
        process.stdout.write(
          JSON.stringify({
            format,
            rows,
            stage,
            ok,
            ms,
            rss: process.memoryUsage.rss(),
            processPeakKiB: process.resourceUsage().maxRSS,
            eventLoopP99Ms: loop.count ? loop.percentile(99) / 1e6 : null,
          }) + '\n',
        )
      }
    }
    try {
      await s3.send(new CreateBucketCommand({ Bucket: prefix }))
      const db = Context.get(await runtime.context(), DbService)
      await runtime.runPromise(
        db.use((d) =>
          d
            .insert(users)
            .values({ id: owner, name: actor.name, username: prefix, isSuperAdmin: true }),
        ),
      )
      if (department) {
        await runtime.runPromise(
          db.executeRows(
            sql`insert into departments(code,name) values(${department},'独立导入样本') returning id`,
          ),
        )
      }
      const source = await measure('generate', () =>
        runtime.runPromise(
          Effect.gen(function* () {
            return yield* writeSpreadsheet({
              format,
              policy: yield* transferPolicy('imports'),
              objectKey: yield* createStorageObjectKey('imports/sources'),
              sheets: [{ name: 'users', headers: USER_IMPORT_HEADERS, rows: generate() }],
            })
          }),
        ),
      )
      process.stdout.write(
        JSON.stringify({
          format,
          rows,
          sourceBytes: source.sizeBytes,
          sourceDigest: source.checksumSha256,
        }) + '\n',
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
      const { id } = await measure('enqueue', () =>
        runtime.runPromise(
          preflightImport({
            jobType: 'users',
            originalFilename: filename,
            sourceObjectKey: source.objectKey,
          }),
        ),
      )
      const stage = (name: 'preflight' | 'commit' | 'report') =>
        measure(name, () =>
          runtime.runPromise(
            executeImportJob(name, { importJobId: id, protocolVersion: 1 }, randomUUID()),
          ),
        )
      expect((await stage('preflight')).outcome).toBe('confirmation')
      const preview = await runtime.runPromise(getImportJobById(id))
      const accepted = (rows * 9) / 10
      expect(preview).toMatchObject({
        totalRows: rows,
        validatedRows: accepted,
        stage: 'confirmation',
      })
      const countCreated = () =>
        runtime.runPromise(db.use((d) => d.$count(users, like(users.username, prefix + 'u%'))))
      expect(await countCreated()).toBe(0)
      const verifyCancellation = async () => {
        const cancelled = await runtime.runPromise(cancelImport(id))
        expect(cancelled).toMatchObject({
          stage: 'cancelled',
          errorCode: 'CANCELLED',
          checkpoint: 0,
        })
        expect(await countCreated()).toBe(0)
      }
      if (rows >= 100000) {
        return await verifyCancellation()
      }
      await measure('confirm', () =>
        runtime.runPromise(
          confirmImport({ id, validationId: preview.validationId!, confirmedRows: accepted }),
        ),
      )
      expect((await stage('commit')).outcome).toBe('report')
      expect(await countCreated()).toBe(accepted)
      const [credentials] = await runtime.runPromise(
        db.use((d) =>
          d
            .select({ total: count() })
            .from(users)
            .innerJoin(accounts, eq(users.id, accounts.userId))
            .where(
              and(
                like(users.username, prefix + 'u%'),
                eq(accounts.providerId, 'credential'),
                isNotNull(accounts.password),
              ),
            ),
        ),
      )
      expect(credentials?.total).toBe(accepted)
      expect((await stage('report')).outcome).toBe('partial_failed')
      expect(await runtime.runPromise(getImportJobById(id))).toMatchObject({
        checkpoint: rows,
        successRows: accepted,
        failedRows: rows - accepted,
        reportStatus: 'succeeded',
      })
      const { downloadUrl, resourceId } = await runtime.runPromise(
        presignImportErrorReportDownload(id),
      )
      const response = await fetch(downloadUrl)
      expect(response.status).toBe(200)
      const body = new Uint8Array(await response.arrayBuffer())
      const reportDigest = createHash('sha256').update(body).digest('hex')
      const [artifact] = await runtime.runPromise(
        db.use((d) =>
          d
            .select({ size: resources.sizeBytes, digest: resources.checksumSha256 })
            .from(resources)
            .where(eq(resources.id, resourceId)),
        ),
      )
      expect(artifact).toEqual({ size: body.length, digest: reportDigest })
      const sheets = unzipSync(body)
      for (const name of ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']) {
        const xml = strFromU8(sheets[name]!)
        expect(xml).not.toContain(password)
        expect(xml.match(/<row /gu)).toHaveLength(rows - accepted + 1)
      }
      process.stdout.write(
        JSON.stringify({ format, rows, reportBytes: body.length, reportDigest }) + '\n',
      )
    } finally {
      await runtime.dispose()
      s3.destroy()
    }
  },
  1200000,
)
