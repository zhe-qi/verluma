import { assert, describe, it } from '@effect/vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { StorageService } from '#infra/storage.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { resources, exportJobs } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { confirmResourceUpload, presignResourceDownload, presignResourceUpload } from './service.ts'

const owner: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  email: 'member@verluma.dev',
  name: '研发成员',
  departmentId: SEED_IDS.deptRd,
  isSuperAdmin: false,
  isDisabled: false,
  dataScope: 'SELF_ONLY',
  visibleDepartmentIds: [],
  roles: [],
}

const manager: AuthenticatedUser = {
  ...owner,
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '研发主管',
  dataScope: 'DEPT_ONLY',
}

const upload = (visibility: 'private' | 'public') =>
  presignResourceUpload({
    originalName: '示例.png',
    mimeType: 'image/png',
    sizeBytes: 12,
    visibility,
  }).pipe(Effect.provideService(CurrentActor, owner))

describe('资源服务访问与下载安全边界', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('客户端拒绝同部门主管确认或下载他人的私有资源', () =>
    Effect.gen(function* () {
      const { resourceId: id } = yield* upload('private')
      const rejectedConfirmation = yield* confirmResourceUpload({ id }, 'client').pipe(
        Effect.provideService(CurrentActor, manager),
        Effect.flip,
      )
      assert.strictEqual(rejectedConfirmation.code, 'DATA_SCOPE_DENIED')

      yield* confirmResourceUpload({ id }, 'client').pipe(
        Effect.provideService(CurrentActor, owner),
      )
      const rejectedDownload = yield* Effect.flip(
        presignResourceDownload({ id, disposition: 'inline' }, 'client'),
      )
      assert.strictEqual(rejectedDownload.code, 'DATA_SCOPE_DENIED')
    }).pipe(
      Effect.provideService(CurrentActor, manager),
      Effect.provide(
        Layer.mergeAll(harness.dbLayer, StorageService.layerStub(), AuthzService.layer),
      ),
    ),
  )

  it.effect('客户端能下载他人已确认的公开资源，两端均以附件和二进制 MIME 签名', () => {
    const storageStub = StorageService.layerStub()
    return Effect.gen(function* () {
      const storage = yield* StorageService
      const sign = vi.fn<typeof storage.presignDownload>(storage.presignDownload)
      const { resourceId: id, objectKey } = yield* upload('public')
      yield* confirmResourceUpload({ id }, 'client').pipe(
        Effect.provideService(CurrentActor, owner),
      )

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
      Effect.provide(Layer.mergeAll(harness.dbLayer, storageStub, AuthzService.layer)),
    )
  })

  it.effect('管理端允许同部门主管按数据范围确认并下载私有资源', () =>
    Effect.gen(function* () {
      const { resourceId: id } = yield* upload('private')
      const confirmed = yield* confirmResourceUpload({ id }, 'admin')
      const download = yield* presignResourceDownload({ id, disposition: 'attachment' }, 'admin')
      assert.strictEqual(confirmed.status, 'uploaded')
      assert.strictEqual(download.resourceId, id)
    }).pipe(
      Effect.provideService(CurrentActor, manager),
      Effect.provide(
        Layer.mergeAll(harness.dbLayer, StorageService.layerStub(), AuthzService.layer),
      ),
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
            objectKey: 'exports/scoped/users-test',
            originalName: '用户.csv',
            mimeType: 'text/csv',
            sizeBytes: 12,
            status: 'uploaded',
          })
          .returning({ id: resources.id }),
      )
      yield* db.use((d) =>
        d.insert(exportJobs).values({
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
    }).pipe(
      Effect.provideService(CurrentActor, owner),
      Effect.provide(
        Layer.mergeAll(harness.dbLayer, StorageService.layerStub(), AuthzService.layer),
      ),
    ),
  )
})
