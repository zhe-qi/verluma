import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, vi } from 'vitest'

import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { SessionStoreService } from '#infra/session-store'
import { StorageService } from '#infra/storage.layer'
import { WebhookService } from '#infra/webhook.layer'
import { ModuleRegistry, createModuleRegistry } from '#shared/module-manifest'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  auditLayerStub,
  hatchetLayerStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import {
  AdminConfirmUploadOutputSchema,
  ListResourcesOutputSchema,
  ResourceSchema,
} from '@verluma/contract'
import {
  exportJobs,
  importJobs,
  params as sysParams,
  resources,
  roles,
  storageDeleteQueue,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleManifest as exportsManifest } from '../exports/module.ts'
import { moduleManifest as importsManifest } from '../imports/module.ts'
import {
  confirmClientResourceUpload,
  confirmResourceUpload,
  getResourceById,
  listResources,
  presignResourceDownload,
  presignResourceUpload,
  removeResource,
} from './service.ts'
import { collectStaleStorageObjects } from './tasks.ts'

const owner: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  email: 'member@verluma.dev',
  name: '研发成员',
  departmentId: SEED_IDS.deptRd,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: SEED_IDS.roleMember,
      code: 'member',
      permissions: ['resource:read', 'resource:write'],
      dataScope: 'SELF_ONLY',
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
}

const manager: AuthenticatedUser = {
  ...owner,
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '研发主管',
  departmentIds: [SEED_IDS.deptRd],
  roles: [{ ...owner.roles[0]!, departmentId: SEED_IDS.deptRd, dataScope: 'DEPT_ONLY' }],
}

const downloadAdmin = { ...manager, isSuperAdmin: true }

const downloadRegistry = Layer.succeed(
  ModuleRegistry,
  createModuleRegistry([exportsManifest, importsManifest], ['resources', 'exports', 'imports']),
)

const upload = (visibility: 'private' | 'public') =>
  presignResourceUpload({
    originalName: '示例.png',
    mimeType: 'image/png',
    sizeBytes: 12,
    visibility,
  }).pipe(Effect.provideService(CurrentActor, owner))

// 部门模块缺失时数据范围恒退化为 SELF_ONLY，跨部门下载与部门主管确认两份用例不可达。
const itEffectWithDepartments = hasDepartmentScope ? it.effect : it.effect.skip

describe('资源服务访问与下载安全边界', () => {
  let harness: PgliteTestHarness
  let envLayer: ReturnType<typeof EnvService.layer>

  function downloadServices(storageLayer = storageLayerStub()) {
    const hatchetLayer = hatchetLayerStub()
    return Layer.mergeAll(
      harness.dbLayer,
      storageLayer,
      AuthzService.layer,
      auditLayerStub(),
      hatchetLayer,
      redisLayerStub(),
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      envLayer,
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      WebhookService.layer().pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, hatchetLayer))),
      downloadRegistry,
    )
  }

  beforeAll(async () => {
    const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    envLayer = EnvService.layer({ ...defaults, NODE_ENV: 'test' })
    harness = await createPgliteTestHarness()
    const db = drizzle({ client: harness.pg })
    await seedDatabase(db)
    await db
      .update(roles)
      .set({ permissions: [...owner.roles[0]!.permissions] })
      .where(eq(roles.id, SEED_IDS.roleMember))
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('客户端拒绝同部门主管确认或下载他人的私有资源', () =>
    Effect.gen(function* () {
      const { resourceId: id } = yield* upload('private')
      const rejectedConfirmation = yield* confirmClientResourceUpload({ id }).pipe(
        Effect.provideService(CurrentActor, manager),
        Effect.flip,
      )
      assert.strictEqual(rejectedConfirmation.code, 'DATA_SCOPE_DENIED')

      yield* confirmClientResourceUpload({ id }).pipe(Effect.provideService(CurrentActor, owner))
      const rejectedDownload = yield* Effect.flip(
        presignResourceDownload({ id, disposition: 'inline' }, 'client'),
      )
      assert.strictEqual(rejectedDownload.code, 'DATA_SCOPE_DENIED')
    }).pipe(Effect.provideService(CurrentActor, manager), Effect.provide(downloadServices())),
  )

  const PUBLIC_DOWNLOAD_CASE = '客户端能下载他人已确认的公开资源，两端均以附件和二进制 MIME 签名'
  it.effect('文件全局读权限不扩大本人写权限，确认与删除均须独立核对', () =>
    Effect.gen(function* () {
      const { resourceId: id } = yield* upload('private')
      const actor: AuthenticatedUser = {
        ...manager,
        roles: [
          {
            ...owner.roles[0]!,
            dataScope: 'ALL',
            scopeOverrides: [
              { permission: 'resource:write', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
            ],
          },
        ],
      }
      const read = getResourceById(id).pipe(Effect.provideService(CurrentActor, actor))
      assert.strictEqual((yield* read).status, 'pending')
      const confirm = yield* confirmResourceUpload({ id }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.flip,
      )
      assert.strictEqual(confirm.code, 'DATA_SCOPE_DENIED')
      const remove = yield* removeResource(id).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.flip,
      )
      assert.strictEqual(remove.code, 'DATA_SCOPE_DENIED')
      assert.strictEqual((yield* read).status, 'pending')
    }).pipe(Effect.provide(downloadServices())),
  )
  itEffectWithDepartments(PUBLIC_DOWNLOAD_CASE, () => {
    const storageStub = storageLayerStub()
    return Effect.gen(function* () {
      const storage = yield* StorageService
      const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
      const { resourceId: id, objectKey } = yield* upload('public')
      yield* confirmClientResourceUpload({ id }).pipe(Effect.provideService(CurrentActor, owner))

      const input = { id, disposition: 'inline' as const }
      const signingStorage = StorageService.of({ ...storage, presignDownload: sign })
      const client = yield* presignResourceDownload(input, 'client').pipe(
        Effect.provideService(StorageService, signingStorage),
      )
      const admin = yield* presignResourceDownload(input, 'admin').pipe(
        Effect.provideService(StorageService, signingStorage),
      )
      assert.include(client.downloadUrl, 'X-Stub-Sign=download')
      assert.strictEqual(admin.downloadUrl, client.downloadUrl)
      assert.deepEqual(sign.mock.calls, [
        [
          {
            objectKey,
            filename: '示例.png',
            disposition: 'attachment',
            responseContentType: 'application/octet-stream',
          },
        ],
        [
          {
            objectKey,
            filename: '示例.png',
            disposition: 'attachment',
            responseContentType: 'application/octet-stream',
          },
        ],
      ])
    }).pipe(
      Effect.provideService(CurrentActor, manager),
      Effect.provide(downloadServices(storageStub)),
    )
  })

  it.effect('对象检查后以事务内主体复核，撤权时拒绝确认与删除，不改变待上传状态', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { resourceId: id } = yield* upload('private')
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['resource:read'] })
              .where(eq(roles.id, SEED_IDS.roleMember)),
          )
          assert.strictEqual((yield* Effect.flip(confirmResourceUpload({ id }))).code, 'FORBIDDEN')
          assert.strictEqual((yield* Effect.flip(removeResource(id))).code, 'FORBIDDEN')
          assert.strictEqual((yield* getResourceById(id)).status, 'pending')
        }),
      )
      .pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  it.effect('管理端确认按事务内的读取范围裁剪回执，客户端确认仍返回本人的完整资源', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { resourceId: id } = yield* presignResourceUpload({
            originalName: '私有文件.png',
            mimeType: 'image/png',
            sizeBytes: 12,
            visibility: 'private',
          }).pipe(Effect.provideService(CurrentActor, manager))
          const role = { ...owner.roles[0]!, dataScope: 'ALL' as const }
          const actor = { ...owner, roles: [role] }
          yield* db.use((d) =>
            d
              .update(roles)
              .set({
                dataScope: 'ALL',
                scopeOverrides: [
                  { permission: 'resource:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
                ],
              })
              .where(eq(roles.id, role.id)),
          )
          const confirm = confirmResourceUpload({ id }).pipe(
            Effect.provideService(CurrentActor, actor),
          )
          const storage = yield* StorageService
          const mismatch = yield* confirm.pipe(
            Effect.provideService(StorageService, {
              ...storage,
              headObject: (key) =>
                storage
                  .headObject(key)
                  .pipe(Effect.map((head) => head && { ...head, contentLength: 13 })),
            }),
            Effect.flip,
          )
          assert.strictEqual(mismatch.code, 'UNPROCESSABLE_ENTITY')
          assert.strictEqual(mismatch.params?.['reason'], '对象存储文件大小与登记值不匹配')
          const receipt = yield* confirm
          assert.deepEqual(receipt, { id })
          assert.deepEqual(AdminConfirmUploadOutputSchema.parse(receipt), { id })
          assert.isFalse(ResourceSchema.safeParse(receipt).success)
          const persisted = yield* getResourceById(id).pipe(
            Effect.provideService(CurrentActor, downloadAdmin),
          )
          assert.strictEqual(persisted.status, 'uploaded')
          assert.strictEqual(persisted.originalName, '私有文件.png')

          const authz = yield* AuthzService
          const denied = yield* upload('private')
          const forbidden = yield* confirmResourceUpload({ id: denied.resourceId }).pipe(
            Effect.provideService(AuthzService, {
              ...authz,
              evaluate: (input) =>
                authz
                  .evaluate(input)
                  .pipe(
                    Effect.map((decision) =>
                      input.action === 'resource:read' ? { ...decision, allowed: false } : decision,
                    ),
                  ),
            }),
          )
          assert.deepEqual(forbidden, { id: denied.resourceId })

          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['resource:write'], scopeOverrides: [] })
              .where(eq(roles.id, role.id)),
          )
          const own = yield* upload('private')
          assert.deepEqual(yield* confirmResourceUpload({ id: own.resourceId }), {
            id: own.resourceId,
          })
          const client = yield* upload('private')
          const confirmed = yield* confirmClientResourceUpload({ id: client.resourceId })
          assert.include(confirmed, {
            id: client.resourceId,
            status: 'uploaded',
            objectKey: client.objectKey,
          })
        }),
      )
      .pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  const DEPT_MANAGER_CONFIRM_CASE = '管理端允许同部门主管按数据范围确认并下载私有资源'
  itEffectWithDepartments(DEPT_MANAGER_CONFIRM_CASE, () =>
    Effect.gen(function* () {
      const { resourceId: id } = yield* upload('private')
      const confirmed = yield* confirmResourceUpload({ id })
      const download = yield* presignResourceDownload({ id, disposition: 'attachment' }, 'admin')
      assert.strictEqual(ResourceSchema.parse(confirmed).status, 'uploaded')
      assert.strictEqual(download.resourceId, id)
    }).pipe(Effect.provideService(CurrentActor, manager), Effect.provide(downloadServices())),
  )

  it.effect('注册的新用途可按归属列出和下载，停用模块后隐藏，扩展数据仅对模块可见', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const purpose = 'contracts.attachment'
      const [file] = yield* db.use((d) =>
        d
          .insert(resources)
          .values({
            ownerId: owner.id,
            purpose,
            extra: { pages: 3 },
            objectKey: 'objects/module-attachment',
            originalName: '模块附件.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 12,
            status: 'uploaded',
          })
          .returning(),
      )
      assert.deepEqual(file!.extra, { pages: 3 })
      const id = file!.id
      const download = (resourceId: string) =>
        Effect.succeed({
          resourceId,
          downloadUrl: 'https://example.com/download',
          expiresAt: '2030-01-01T00:00:00Z',
        })
      const registry = createModuleRegistry(
        [
          {
            id: 'contracts',
            contributes: {
              resourceDownloaders: [{ purpose, download }],
            },
          },
        ],
        ['contracts'],
      )
      const list = listResources({
        page: 1,
        pageSize: 10,
        sortBy: 'createdAt',
        sortOrder: 'desc',
        keyword: '模块附件',
      })
      const sign = presignResourceDownload({ id, disposition: 'attachment' })
      assert.strictEqual((yield* list).items.length, 0)
      assert.strictEqual((yield* Effect.flip(sign)).status, 403)
      const active = Effect.gen(function* () {
        const page = yield* list
        assert.isTrue(ListResourcesOutputSchema.parse(page).items[0]?.managedByModule)
        assert.strictEqual(page.items.length, 1)
        assert.strictEqual(page.items[0]?.id, id)
        assert.notProperty(page.items[0]!, 'extra')
        assert.notProperty(yield* getResourceById(id), 'extra')
        assert.strictEqual((yield* sign).resourceId, id)
        const other = { ...owner, id: manager.id }
        assert.strictEqual(
          (yield* list.pipe(Effect.provideService(CurrentActor, other))).items.length,
          0,
        )
        assert.strictEqual(
          (yield* Effect.flip(sign).pipe(Effect.provideService(CurrentActor, other))).status,
          403,
        )
      })
      yield* active.pipe(Effect.provideService(ModuleRegistry, registry))
    }).pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  it.effect.each(['export_artifact', 'import_error_report'] as const)(
    '按用途分派 %s，缺少所属模块时拒绝签名',
    (purpose) =>
      Effect.gen(function* () {
        const db = yield* DbService
        const storage = yield* StorageService
        const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
        const objectKey = `objects/${purpose}`
        const [file] = yield* db.use((d) =>
          d
            .insert(resources)
            .values({
              ownerId: manager.id,
              purpose,
              objectKey,
              originalName: '产物.csv',
              versionId: 'artifact-version',
              mimeType: 'text/csv',
              sizeBytes: 12,
              status: 'uploaded',
            })
            .returning({ id: resources.id }),
        )
        const resourceId = file!.id
        if (purpose === 'export_artifact') {
          yield* db.use((d) =>
            d.insert(exportJobs).values({
              protocolVersion: 1,
              stage: 'done',
              completedAt: sql`now()`,
              ownerId: manager.id,
              jobType: 'dicts',
              resourceId,
              status: 'succeeded',
            }),
          )
        } else {
          yield* db.use((d) =>
            d.insert(importJobs).values({
              protocolVersion: 1,
              stage: 'done',
              completedAt: sql`now()`,
              reportStatus: 'succeeded',
              ownerId: manager.id,
              jobType: 'users',
              errorResourceId: resourceId,
              sourceObjectKey: 'objects/import-source-fixture',
              sourceEtag: 'fixture-etag',
              originalFilename: '用户.csv',
              status: 'partial_failed',
            }),
          )
        }

        const download = presignResourceDownload({
          id: resourceId,
          disposition: 'attachment',
        }).pipe(Effect.provideService(StorageService, { ...storage, presignDownload: sign }))
        const installed = purpose === 'export_artifact' ? importsManifest : exportsManifest
        const denied = yield* download.pipe(
          Effect.provideService(
            ModuleRegistry,
            createModuleRegistry([installed], ['resources', installed.id]),
          ),
          Effect.flip,
        )
        assert.strictEqual(denied.status, 403)
        assert.strictEqual(denied.code, 'FORBIDDEN')
        assert.lengthOf(sign.mock.calls, 0)
        const result = yield* download
        assert.strictEqual(result.resourceId, resourceId)
        assert.include(result.downloadUrl, 'X-Stub-Sign=download')
        assert.lengthOf(sign.mock.calls, 1)
        assert.strictEqual(sign.mock.calls[0]?.[0].objectKey, objectKey)
        assert.strictEqual(sign.mock.calls[0]?.[0].versionId, 'artifact-version')
      }).pipe(
        Effect.provideService(CurrentActor, downloadAdmin),
        Effect.provideService(CurrentRequestContext, {
          authMode: 'cookie',
          ipAddress: null,
          userAgent: null,
          sessionId: 'resource-download-session',
          traceId: 'resource-download-trace',
          user: downloadAdmin,
        }),
        Effect.provide(downloadServices()),
      ),
  )

  it.effect('导出文件所有者缺少读取权限时，两端通用资源入口均拒绝重签', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const [file] = yield* db.use((d) =>
        d
          .insert(resources)
          .values({
            ownerId: owner.id,
            objectKey: 'objects/users-test',
            purpose: 'export_artifact',
            originalName: '用户.csv',
            mimeType: 'text/csv',
            sizeBytes: 12,
            status: 'uploaded',
          })
          .returning({ id: resources.id }),
      )
      yield* db.use((d) =>
        d.insert(exportJobs).values({
          protocolVersion: 1,
          stage: 'done',
          completedAt: sql`now()`,
          ownerId: owner.id,
          jobType: 'users',
          resourceId: file!.id,
          status: 'succeeded',
        }),
      )
      const storage = yield* StorageService
      const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
      for (const surface of ['admin', 'client'] as const) {
        const denied = yield* presignResourceDownload(
          { id: file!.id, disposition: 'attachment' },
          surface,
        ).pipe(
          Effect.provideService(StorageService, { ...storage, presignDownload: sign }),
          Effect.flip,
        )
        assert.strictEqual(denied.code, 'FORBIDDEN')
      }
      assert.lengthOf(sign.mock.calls, 0)
      const deletion = yield* Effect.flip(removeResource(file!.id))
      assert.strictEqual(deletion.code, 'DEPENDENCY_IN_USE')
      const [persisted] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, file!.id)),
      )
      assert.isNull(persisted?.deletedAt)
      const [job] = yield* db.use((d) =>
        d.select().from(exportJobs).where(eq(exportJobs.resourceId, file!.id)),
      )
      assert.strictEqual(job?.status, 'succeeded')
    }).pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  it.effect('确认上传时校验 ETag 并流式回退 SHA-256，按已确认版本签发下载', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const body = Buffer.from('abc')
      const checksumSha256 = createHash('sha256').update(body).digest('hex')
      const { objectKey, resourceId: id } = yield* presignResourceUpload({
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: body.byteLength,
        visibility: 'private',
        checksumSha256,
      })
      const headObject: typeof storage.headObject = (key) =>
        storage
          .headObject(key)
          .pipe(Effect.map((head) => head && { ...head, checksumSha256: null }))
      const put = (bytes: Uint8Array) =>
        storage.putObject({ objectKey, mimeType: 'text/plain', body: bytes })
      const getObject = vi.fn<typeof storage.getObject>(storage.getObject)
      const downloadTo = vi.fn<typeof storage.downloadTo>(storage.downloadTo)
      const confirm = (etag?: string) =>
        confirmResourceUpload({ id, etag }).pipe(
          Effect.provideService(StorageService, { ...storage, headObject, getObject, downloadTo }),
        )
      yield* put(Buffer.from('xyz'))
      assert.strictEqual((yield* Effect.flip(confirm())).status, 422)
      const uploaded = yield* put(body)
      assert.strictEqual((yield* Effect.flip(confirm('wrong-etag'))).status, 422)
      const db = yield* DbService
      const readRow = db.use((d) => d.select().from(resources).where(eq(resources.id, id)))
      const [pending] = yield* readRow
      assert.strictEqual(pending?.status, 'pending')
      assert.isNull(pending?.versionId)

      const confirmed = yield* confirm(`"${uploaded.etag}"`)
      assert.strictEqual(ResourceSchema.parse(confirmed).status, 'uploaded')
      assert.isEmpty(getObject.mock.calls)
      assert.lengthOf(downloadTo.mock.calls, 2)
      assert.include(downloadTo.mock.calls[1]?.[0], {
        objectKey,
        etag: uploaded.etag,
        versionId: uploaded.versionId,
        sizeBytes: body.byteLength,
        maxBytes: body.byteLength,
      })
      const [persisted] = yield* readRow
      assert.strictEqual(persisted?.versionId, uploaded.versionId)
      assert.strictEqual(persisted?.etag, uploaded.etag)
      const download = yield* presignResourceDownload({ id, disposition: 'attachment' })
      assert.strictEqual(
        new URL(download.downloadUrl).searchParams.get('versionId'),
        uploaded.versionId,
      )
    }).pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  it.effect('无版本文件缺少强 ETag 时拒绝确认，资源仍为待上传', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const { resourceId: id } = yield* upload('private')
      for (const etag of [null, '""', 'W/"weak"']) {
        const failure = yield* confirmClientResourceUpload({ id }).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            headObject: (key) =>
              storage.headObject(key).pipe(Effect.map((head) => head && { ...head, etag })),
          }),
          Effect.flip,
        )
        assert.strictEqual(failure.status, 422)
      }
      assert.strictEqual((yield* getResourceById(id)).status, 'pending')
    }).pipe(Effect.provideService(CurrentActor, owner), Effect.provide(downloadServices())),
  )

  it.effect('无版本文件的 ETag 或大小无法复核、对象已丢失时不签发下载链接', () =>
    Effect.gen(function* () {
      const storage = yield* StorageService
      const { resourceId: id, objectKey } = yield* upload('private')
      yield* storage.putObject({ objectKey, mimeType: 'image/png', body: Buffer.alloc(12) })
      yield* confirmResourceUpload({ id })
      const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
      const download = (headObject: typeof storage.headObject) =>
        presignResourceDownload({ id, disposition: 'attachment' }).pipe(
          Effect.provideService(StorageService, { ...storage, headObject, presignDownload: sign }),
          Effect.flip,
        )
      const unknown = yield* download((key) =>
        storage.headObject(key).pipe(Effect.map((head) => head && { ...head, etag: null })),
      )
      assert.strictEqual(unknown.code, 'STATE_TRANSITION_CONFLICT')
      assert.strictEqual(unknown.status, 409)
      const resized = yield* download((key) =>
        storage.headObject(key).pipe(Effect.map((head) => head && { ...head, contentLength: 13 })),
      )
      assert.strictEqual(resized.status, 409)
      const db = yield* DbService
      yield* db.use((d) => d.update(resources).set({ etag: null }).where(eq(resources.id, id)))
      assert.strictEqual((yield* download(storage.headObject)).status, 409)
      yield* storage.deleteObject(objectKey)
      const missing = yield* download(storage.headObject)
      assert.strictEqual(missing.code, 'NOT_FOUND')
      assert.strictEqual(missing.status, 404)
      assert.isEmpty(sign.mock.calls)
    }).pipe(
      Effect.provideService(CurrentActor, owner),
      Effect.provide(downloadServices(storageLayerStub(undefined, { versioned: false }))),
    ),
  )

  it.effect('通用资源锁定审计前值并在同一事务软删入队，删除失败后回收对象', () => {
    let failDelete = true
    const audits: AuditLogInput[] = []
    return Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const { resourceId, objectKey } = yield* upload('private')
      yield* confirmResourceUpload({ id: resourceId })
      const stored = yield* storage.headObject(objectKey)
      assert.isNotNull(stored)
      const page = yield* listResources({
        page: 1,
        pageSize: 100,
        sortBy: 'createdAt',
        sortOrder: 'desc',
      })
      assert.isFalse(page.items.find((item) => item.id === resourceId)?.managedByModule)
      const queries = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(harness.pg, 'query')),
        (query) => removeResource(resourceId).pipe(Effect.map(() => query.mock.calls.slice())),
        (query) => Effect.sync(() => query.mockRestore()),
      )
      const lockedRead = queries.findIndex(([query]) =>
        /select .*from "resources".*for update/i.test(query),
      )
      const softDelete = queries.findIndex(([query]) => /^update "resources"/i.test(query))
      assert.isAtLeast(lockedRead, 0)
      assert.isAbove(softDelete, lockedRead)
      const deletionAudit = audits.find(({ action }) => action === 'resource:delete')
      assert.include(deletionAudit, {
        resourceType: 'resource',
        action: 'resource:delete',
        resourceId,
      })
      assert.include(deletionAudit?.beforeSnapshot, {
        id: resourceId,
        status: 'uploaded',
      })
      const [deleted] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, resourceId)),
      )
      assert.isNotNull(deleted?.deletedAt)

      const readQueue = db.use((d) =>
        d.select().from(storageDeleteQueue).where(eq(storageDeleteQueue.objectKey, objectKey)),
      )
      assert.lengthOf(yield* readQueue, 1)
      assert.isNotNull(yield* storage.headObject(objectKey))
      failDelete = false
      yield* TestClock.adjust('5 minutes')
      yield* collectStaleStorageObjects()
      assert.lengthOf(yield* readQueue, 0)
      assert.isNull(yield* storage.headObject(objectKey))
    }).pipe(
      Effect.provideService(CurrentActor, owner),
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          AuthzService.layer,
          storageLayerStub(undefined, { shouldFailDelete: () => failDelete }),
          auditLayerStub(audits),
          downloadRegistry,
        ),
      ),
    )
  })

  it.effect('巡检只回收超过一天未确认的通用上传', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const storage = yield* StorageService
      const stale = yield* upload('private')
      const avatar = yield* storage.presignUpload({
        prefix: 'avatars',
        mimeType: 'image/png',
        sizeBytes: 12,
      })
      yield* db.use((d) =>
        d.insert(resources).values({
          objectKey: avatar.objectKey,
          originalName: 'avatar.png',
          mimeType: 'image/png',
          sizeBytes: 12,
          purpose: 'avatar',
          ownerId: owner.id,
        }),
      )
      yield* TestClock.adjust('25 hours')
      const fresh = yield* upload('private')
      yield* collectStaleStorageObjects()

      const [expired] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, stale.resourceId)),
      )
      assert.instanceOf(expired?.deletedAt, Temporal.Instant)
      assert.isNull(yield* storage.headObject(stale.objectKey))
      assert.isNotNull(yield* storage.headObject(fresh.objectKey))
      assert.isNotNull(yield* storage.headObject(avatar.objectKey))
    }).pipe(Effect.provide(Layer.mergeAll(harness.dbLayer, storageLayerStub()))),
  )

  it.effect('上传预签名遵循 sys.upload_max_mb 参数上下调（管理端与客户端均生效）', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const mib = 1024 * 1024
          const setUploadMaxMb = (value: string) =>
            db.use((d) =>
              d.update(sysParams).set({ value }).where(eq(sysParams.key, 'sys.upload_max_mb')),
            )

          // 下调上限为 2 MiB：5 MiB 上传在管理端与客户端流程均被拒
          yield* setUploadMaxMb('2')
          for (const actor of [manager, owner]) {
            const rejected = yield* presignResourceUpload({
              originalName: '超限文件.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 5 * mib,
              visibility: 'private',
            }).pipe(Effect.provideService(CurrentActor, actor), Effect.flip)
            assert.strictEqual(rejected.code, 'UNPROCESSABLE_ENTITY')
          }

          // 上调上限为 40 MiB：25 MiB 上传在管理端与客户端流程均可签发并确认
          yield* setUploadMaxMb('40')
          for (const [surface, actor] of [
            ['admin', manager],
            ['client', owner],
          ] as const) {
            const signed = yield* presignResourceUpload({
              originalName: `${surface}-大文件.pdf`,
              mimeType: 'application/pdf',
              sizeBytes: 25 * mib,
              visibility: 'private',
            }).pipe(Effect.provideService(CurrentActor, actor))
            assert.strictEqual(signed.maxSizeBytes, 40 * mib)
            const confirm =
              surface === 'client' ? confirmClientResourceUpload : confirmResourceUpload
            const confirmed = yield* confirm({ id: signed.resourceId }).pipe(
              Effect.provideService(CurrentActor, actor),
            )
            assert.strictEqual(ResourceSchema.parse(confirmed).status, 'uploaded')
          }

          // 已有参数值非法时 fail-closed 停止签发，防止损坏配置静默放宽上限
          yield* setUploadMaxMb('invalid')
          const invalidConfigError = yield* presignResourceUpload({
            originalName: '损坏配置.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1 * mib,
            visibility: 'private',
          }).pipe(Effect.provideService(CurrentActor, owner), Effect.flip)
          assert.strictEqual(invalidConfigError.code, 'INTERNAL_SERVER_ERROR')

          // 仅当参数记录缺失时回退默认 20 MiB
          yield* db.use((d) => d.delete(sysParams).where(eq(sysParams.key, 'sys.upload_max_mb')))
          const fallbackSigned = yield* presignResourceUpload({
            originalName: '默认上限.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 20 * mib,
            visibility: 'private',
          }).pipe(Effect.provideService(CurrentActor, owner))
          assert.strictEqual(fallbackSigned.maxSizeBytes, 20 * mib)

          const overFallback = yield* presignResourceUpload({
            originalName: '超默认上限.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 20 * mib + 1,
            visibility: 'private',
          }).pipe(Effect.provideService(CurrentActor, owner), Effect.flip)
          assert.strictEqual(overFallback.code, 'UNPROCESSABLE_ENTITY')
        }),
      )
      .pipe(Effect.provide(downloadServices())),
  )
})
