import { randomUUID } from 'node:crypto'

import { RPCSerializer } from '@orpc/client'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import { describe, expect, it as baseTest, vi } from 'vitest'

import { collectStaleStorageObjects } from '#features/resources/tasks'
import { createHttpApp } from '#http/app'
import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { EnvService, parseEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { SessionStoreService } from '#infra/session-store'
import { buildRandomObjectKey, StorageService } from '#infra/storage.layer'
import { CsvService, transferFormats } from '#infra/table-capabilities'
import { transferPolicy } from '#infra/transfer-policy'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { createHttpTestRouters } from '#testing/http-routers'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  authLayerStub,
  createHatchetStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import {
  exportJobs,
  importJobs,
  outboxEvents,
  resources,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { EXPORT_FILE_TASK, EXPORT_RECONCILE_TASK } from './exports/service.ts'
import { createTasks as createExportHatchetTasks } from './exports/tasks.ts'

const ADMIN_USER_ID = '0195b4e2-0000-7000-8000-000000000201'
const MEMBER_USER_ID = '0195b4e2-0000-7000-8000-000000000202'
const DEPT_ROOT_ID = '0195b4e2-0000-7000-8000-000000000001'
const DEPT_ENG_ID = '0195b4e2-0000-7000-8000-000000000002'

// 只共享迁移快照。每个场景都要写数据，独立恢复可避免执行顺序改变列表总数或账号状态。
const it = baseTest.extend('harness', async ({ signal }, { onCleanup }) => {
  const harness = await createPgliteTestHarness()
  onCleanup(() => harness.close())
  signal.throwIfAborted()
  await seedDatabase(drizzle({ client: harness.pg }))
  return harness
})

describe('管理台跨模块接口集成', () => {
  const env = parseEnv({
    NODE_ENV: 'test',
    APP_ROLE: 'all',
    APP_PORT: '3000',
    APP_HOST: '127.0.0.1',
    APP_TRUST_PROXY: 'loopback',
    APP_PUBLIC_URL: 'http://localhost:3000',
    ADMIN_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
    DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
    REDIS_URL: 'redis://localhost:6379/0',
    BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3000',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'verluma-private',
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    S3_FORCE_PATH_STYLE: 'true',
    CAPTCHA_PROVIDER: 'stub',
    HATCHET_PROVIDER: 'stub',
    HATCHET_CLIENT_TOKEN: '',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    OTEL_SERVICE_NAME: 'verluma-api',
  })

  async function buildFullSliceApp(harness: PgliteTestHarness, importReaderId?: string) {
    const stubHatchet = createHatchetStub()
    const redisLayer = redisLayerStub()
    const authzLayer = AuthzService.layer.pipe(Layer.provide(redisLayer))
    const auditLayer = AuditService.layerLive.pipe(Layer.provide(harness.dbLayer))
    const storageLayer = storageLayerStub()
    const sessionStoreLayer = SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer))
    const sseHubLayer = SseHubService.layer()

    const appLayer = Layer.mergeAll(
      Layer.succeed(EnvService, env),
      harness.dbLayer,
      redisLayer,
      sessionStoreLayer,
      authzLayer,
      auditLayer,
      storageLayer,
      CsvService.layer,
      stubHatchet.layer,
      sseHubLayer,
    )
    const runtime = ManagedRuntime.make(appLayer)
    const sessionExpiry = Temporal.Instant.fromEpochMilliseconds(
      await runtime.runPromise(Clock.currentTimeMillis),
    ).add({ hours: 1 })
    const adminSessionId = '0195b4e2-0000-7000-8000-000000009001'
    const sessions = await runtime.runPromise(SessionStoreService)
    await runtime.runPromise(
      sessions.seedSession({
        id: adminSessionId,
        userId: ADMIN_USER_ID,
        token: 'admin-cookie',
        ipAddress: '127.0.0.1',
        userAgent: 'test',
        expiresAt: sessionExpiry,
      }),
    )
    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const wideEventSink = WideEventSink.of({ emit: () => Effect.void })
    const auth = await Effect.runPromise(
      Effect.provide(
        AuthService,
        authLayerStub({
          sessionsByCookie: {
            'admin-cookie': {
              sessionId: adminSessionId,
              userId: ADMIN_USER_ID,
              email: 'admin@verluma.dev',
              name: '系统超管',
              expiresAt: sessionExpiry.toString(),
            },
            'member-cookie': {
              sessionId: '0195b4e2-0000-7000-8000-000000009002',
              userId: MEMBER_USER_ID,
              email: 'member@verluma.dev',
              name: '研发成员',
              expiresAt: sessionExpiry.toString(),
            },
            ...(importReaderId
              ? {
                  'import-reader-cookie': {
                    sessionId: randomUUID(),
                    userId: importReaderId,
                    email: null,
                    name: '导入历史专员',
                    expiresAt: sessionExpiry.toString(),
                  },
                }
              : {}),
          },
        }),
      ),
    )

    const app = await createHttpApp({
      env,
      health,
      wideEventSink,
      auth,
      effectRuntime: runtime,
      routers: createHttpTestRouters(),
    })

    const rpcCall = async <T = unknown>(
      path: string,
      input: Record<string, unknown>,
      cookie = 'better-auth.session_token=admin-cookie',
    ) => {
      const send = (endpoint: string, body: Record<string, unknown>, proof?: string) =>
        app.inject({
          method: 'POST',
          url: `/api/rpc/${endpoint}`,
          headers: {
            origin: 'http://localhost:5173',
            cookie,
            ...(proof && { 'x-verluma-step-up': proof }),
            'content-type': 'application/json',
          },
          payload: JSON.stringify({ json: body }),
        })
      let res = await send(path, input)
      if (
        res.statusCode === 403 &&
        res.json().json?.code === 'STEP_UP_REQUIRED' &&
        cookie === 'better-auth.session_token=admin-cookie'
      ) {
        const verified = await send('admin/auth/verifyStepUp', {
          challenge: res.json().json.data.stepUp.challenge,
          method: 'password',
          password: 'VerlumaAdmin!2026',
        })
        if (verified.statusCode !== 200) {
          throw new Error(`测试管理员身份复验失败，HTTP ${verified.statusCode}`)
        }
        res = await send(path, input, verified.json().json.proof)
      }
      const parsed = res.body ? (res.json() as { json?: T; code?: string }) : undefined
      return { statusCode: res.statusCode, body: parsed, data: parsed?.json }
    }

    return {
      app,
      runtime,
      stubHatchet,
      sessionExpiry,
      wideEventSink,
      rpcCall,
      close: async () => {
        await app.close()
        await runtime.dispose()
      },
    }
  }

  it('导入专员可列出自己的任务和下载报告，导出读权限仍独立校验', async ({ harness }) => {
    const db = drizzle({ client: harness.pg })
    const readerId = randomUUID()
    const roleId = randomUUID()
    const reportId = randomUUID()
    const reportKey = buildRandomObjectKey(1_700_000_000_000, 'imports/reports')
    const jobId = randomUUID()
    await db.transaction(async (tx) => {
      await tx
        .insert(users)
        .values({ id: readerId, name: '导入历史专员', username: 'import_history_reader' })
      await tx.insert(roles).values({
        id: roleId,
        code: 'import_history_reader',
        name: '导入历史专员',
        permissions: ['import:read'],
        dataScope: 'SELF_ONLY',
      })
      await tx.insert(userRoles).values({ userId: readerId, roleId })
      await tx.insert(resources).values({
        id: reportId,
        ownerId: readerId,
        objectKey: reportKey,
        originalName: 'reader.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 10,
        status: 'uploaded',
        purpose: 'import_error_report',
      })
      await tx.insert(importJobs).values({
        id: jobId,
        ownerId: readerId,
        jobType: 'users',
        status: 'partial_failed',
        protocolVersion: 1,
        stage: 'done',
        completedAt: sql`now()`,
        reportStatus: 'succeeded',
        originalFilename: 'readers.xlsx',
        sourceObjectKey: 'imports/sources/reader.xlsx',
        sourceEtag: 'fixture-etag',
        errorResourceId: reportId,
      })
    })
    const ctx = await buildFullSliceApp(harness, readerId)
    try {
      const storage = await ctx.runtime.runPromise(StorageService)
      const reportFile = await ctx.runtime.runPromise(
        storage.putObject({
          objectKey: reportKey,
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          body: Buffer.alloc(10),
        }),
      )
      await db.update(resources).set({ etag: reportFile.etag }).where(eq(resources.id, reportId))
      const cookie = 'better-auth.session_token=import-reader-cookie'
      const jobs = await ctx.rpcCall<{ items: { id: string }[] }>('admin/imports/list', {}, cookie)
      expect(jobs.statusCode).toBe(200)
      expect(jobs.data?.items.map(({ id }) => id)).toEqual([jobId])
      const report = await ctx.rpcCall<{ downloadUrl: string }>(
        'admin/imports/presignErrorReportDownload',
        { id: jobId },
        cookie,
      )
      expect(report.statusCode).toBe(200)
      expect(report.data?.downloadUrl).toContain('X-Stub-Sign=download')
      await ctx.runtime.runPromise(
        storage.putObject({
          objectKey: reportKey,
          mimeType: 'application/octet-stream',
          body: Buffer.alloc(10, 1),
        }),
      )
      expect(
        (await ctx.rpcCall('admin/imports/presignErrorReportDownload', { id: jobId }, cookie))
          .statusCode,
      ).toBe(409)
      expect((await ctx.rpcCall('admin/exports/list', {}, cookie)).statusCode).toBe(403)
    } finally {
      await ctx.close()
    }
  })

  it('未配置文件处理容量返回 503，拒绝后没有任务和投递意图', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    const db = drizzle({ client: harness.pg })
    try {
      vi.stubEnv('NODE_ENV', 'development')
      vi.stubEnv('VERLUMA_TRANSFER_BUDGET', '')
      const response = await ctx.rpcCall<{ code: string }>('admin/exports/create', {
        jobType: 'dicts',
        format: 'csv',
      })
      expect(response.statusCode).toBe(503)
      expect(response.data?.code).toBe('SERVICE_UNAVAILABLE')
      expect(await db.select().from(exportJobs)).toHaveLength(0)
      expect(
        await db.select().from(outboxEvents).where(eq(outboxEvents.taskName, EXPORT_FILE_TASK)),
      ).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
      await ctx.close()
    }
  })

  it('严格导出入口拒绝无效筛选且不创建任务', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    try {
      const db = drizzle({ client: harness.pg })
      const responses = await Promise.all(
        [{ departmentId: 'invalid' }, { status: 'invalid' }, { roleId: randomUUID() }].map(
          (filters) =>
            ctx.rpcCall('admin/exports/createUsers', { filters, format: 'csv', columns: ['name'] }),
        ),
      )
      expect(responses.map(({ statusCode }) => statusCode)).toEqual([400, 400, 400])
      expect(await db.$count(exportJobs)).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('字典与参数校验、游标分页、资源预签名及重复确认冲突', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    try {
      // 1. Dicts CRUD + 子项 CRUD + 审计日志落库
      const createdDict = await ctx.rpcCall<{ id: string; code: string }>('admin/dicts/create', {
        code: 'order_status',
        name: '订单状态',
      })
      expect(createdDict.statusCode).toBe(200)
      expect(createdDict.data?.code).toBe('order_status')

      const createdItem = await ctx.rpcCall<{ id: string; dictCode: string }>(
        'admin/dicts/createItem',
        {
          dictTypeId: createdDict.data!.id,
          value: 'paid',
          label: '已支付',
        },
      )
      expect(createdItem.statusCode).toBe(200)
      expect(createdItem.data?.dictCode).toBe('order_status')

      const updatedDict = await ctx.rpcCall<{ name: string }>('admin/dicts/update', {
        id: createdDict.data!.id,
        name: '订单流转状态',
      })
      expect(updatedDict.statusCode).toBe(200)
      expect(updatedDict.data?.name).toBe('订单流转状态')

      // 2. Params 值类型校验 + Cursor 分页
      const invalidNumberParam = await ctx.rpcCall('admin/params/create', {
        key: 'sys.max_retry',
        name: '最大重试次数',
        value: 'not-a-number',
        valueType: 'number',
      })
      expect(invalidNumberParam.statusCode).toBe(422)

      const okParam = await ctx.rpcCall<{ id: string }>('admin/params/create', {
        key: 'sys.max_retry',
        name: '最大重试次数',
        value: '5',
        valueType: 'number',
        isPublic: true,
      })
      expect(okParam.statusCode).toBe(200)

      // 只读参数：不变量由条件原子 SQL 保证，0 行返回 409 IMMUTABLE_RESOURCE 而非误报 404
      const readonlyParam = await ctx.rpcCall<{ id: string; updatedAt: string }>(
        'admin/params/create',
        {
          key: 'sys.locked',
          name: '只读配置',
          value: '1',
          valueType: 'number',
          isReadonly: true,
        },
      )
      expect(readonlyParam.statusCode).toBe(200)

      const updateReadonly = await ctx.rpcCall('admin/params/update', {
        id: readonlyParam.data!.id,
        expectedUpdatedAt: readonlyParam.data!.updatedAt,
        value: '2',
      })
      expect(updateReadonly.statusCode).toBe(409)
      expect(JSON.stringify(updateReadonly.body ?? {})).toContain('IMMUTABLE_RESOURCE')

      const removeReadonly = await ctx.rpcCall('admin/params/remove', {
        id: readonlyParam.data!.id,
      })
      expect(removeReadonly.statusCode).toBe(409)
      expect(JSON.stringify(removeReadonly.body ?? {})).toContain('IMMUTABLE_RESOURCE')

      // 不存在的参数仍是 404（三态区分的关键断言）
      const updateMissing = await ctx.rpcCall('admin/params/update', {
        id: '0195b4e2-0000-7000-8000-00000000dead',
        expectedUpdatedAt: readonlyParam.data!.updatedAt,
        value: '3',
      })
      expect(updateMissing.statusCode).toBe(404)

      // 关键词过滤：多列 ILIKE 命中，且 LIKE 通配符按字面量转义（'%' 不应命中任何参数）
      const keywordHit = await ctx.rpcCall<{ items: Array<{ key: string }> }>('admin/params/list', {
        page: 1,
        pageSize: 10,
        keyword: 'max_retry',
      })
      expect(keywordHit.statusCode).toBe(200)
      expect(keywordHit.data?.items.map((item) => item.key)).toContain('sys.max_retry')

      const wildcardMiss = await ctx.rpcCall<{ items: Array<{ key: string }> }>(
        'admin/params/list',
        { page: 1, pageSize: 10, keyword: '%' },
      )
      expect(wildcardMiss.statusCode).toBe(200)
      expect(wildcardMiss.data?.items).toEqual([])

      const cursorPage1 = await ctx.rpcCall<{
        items: Array<{ key: string }>
        nextCursor: string | null
        hasMore: boolean
      }>('admin/params/listCursor', { limit: 1, sortBy: 'key', sortOrder: 'asc' })
      expect(cursorPage1.statusCode).toBe(200)
      expect(cursorPage1.data?.items).toHaveLength(1)
      expect(cursorPage1.data?.hasMore).toBe(true)
      expect(cursorPage1.data?.nextCursor).toBeTruthy()

      const cursorPage2 = await ctx.rpcCall<{ items: Array<{ key: string }> }>(
        'admin/params/listCursor',
        { limit: 1, sortBy: 'key', sortOrder: 'asc', cursor: cursorPage1.data!.nextCursor! },
      )
      expect(cursorPage2.statusCode).toBe(200)
      expect(cursorPage2.data?.items).toHaveLength(1)
      expect(cursorPage2.data!.items[0]!.key > cursorPage1.data!.items[0]!.key).toBe(true)

      // 3. Resources 双预签名上传 + 原子 confirmUpload（ETag 不匹配拒绝 422、重复确认必须 409）+ 私有下载
      const presigned = await ctx.rpcCall<{
        resourceId: string
        objectKey: string
        uploadUrl: string
      }>('admin/resources/presignUpload', {
        originalName: '合同扫描件.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        visibility: 'private',
      })
      expect(presigned.statusCode).toBe(200)
      expect(presigned.data?.uploadUrl).toContain('X-Stub-Sign=upload')

      const wrongEtagConfirm = await ctx.rpcCall('admin/resources/confirmUpload', {
        id: presigned.data!.resourceId,
        etag: '"etag-mismatch"',
      })
      expect(wrongEtagConfirm.statusCode).toBe(422)

      const confirmed1 = await ctx.rpcCall<{ status: string }>('admin/resources/confirmUpload', {
        id: presigned.data!.resourceId,
        etag: `"stub-etag-${presigned.data!.objectKey.slice(-8)}"`,
      })
      expect(confirmed1.statusCode).toBe(200)
      expect(confirmed1.data?.status).toBe('uploaded')

      const confirmed2 = await ctx.rpcCall('admin/resources/confirmUpload', {
        id: presigned.data!.resourceId,
      })
      expect(confirmed2.statusCode).toBe(409)

      const download = await ctx.rpcCall<{ downloadUrl: string }>(
        'admin/resources/presignDownload',
        { id: presigned.data!.resourceId, disposition: 'attachment' },
      )
      expect(download.statusCode).toBe(200)
      expect(download.data?.downloadUrl).toContain('X-Stub-Sign=download')

      // 4. 禁用原文件直传，仅允许当前用户提交通过服务端解码校验的 WebP。
      const avatarPresign = await ctx.rpcCall('admin/auth/presignAvatarUpload', {
        mimeType: 'image/png',
        sizeBytes: 1024,
      })
      expect(avatarPresign.statusCode).toBe(422)
      expect(JSON.stringify(avatarPresign.body ?? {})).toContain('UNPROCESSABLE_ENTITY')

      const meWithDefaultAvatar = await ctx.rpcCall<{ user: { avatarUrl: string | null } }>(
        'admin/auth/me',
        {},
      )
      expect(meWithDefaultAvatar.statusCode).toBe(200)
      expect(meWithDefaultAvatar.data?.user.avatarUrl).toBeNull()

      const cookie = 'better-auth.session_token=admin-cookie'
      const updateAvatar = async (bytes: Uint8Array<ArrayBuffer>) => {
        const form = new RPCSerializer().serialize({
          avatarWebp: new File([bytes], 'avatar.webp', { type: 'image/webp' }),
        })
        if (!(form instanceof FormData)) {
          throw Error('应通过 multipart 上传头像')
        }
        const req = new Request('http://localhost', { method: 'POST', body: form })
        return ctx.app.inject({
          method: 'POST',
          url: '/api/rpc/admin/auth/updateProfile',
          headers: {
            cookie,
            origin: env.ADMIN_ORIGIN,
            'content-type': req.headers.get('content-type')!,
          },
          payload: Buffer.from(await req.arrayBuffer()),
        })
      }
      expect((await updateAvatar(Buffer.alloc(64))).statusCode).toBe(422)
      const bytes = Buffer.from(
        'UklGRiQAAABXRUJQVlA4TBgAAAAv/8A/AAfQ//73v/8BAEX6/58i+p/6338=',
        'base64',
      )
      const saved = await updateAvatar(bytes)
      expect(saved.statusCode).toBe(200)
      const url = saved.json().json.avatarUrl as string
      expect(url).toMatch(
        new RegExp('^' + env.ADMIN_ORIGIN + '/api/avatars/' + ADMIN_USER_ID + '/'),
      )
      const path = new URL(url).pathname
      const readAvatar = async () =>
        (await ctx.rpcCall<{ user: { avatarUrl: string | null } }>('admin/auth/me', {})).data?.user
          .avatarUrl
      expect(await readAvatar()).toBe(url)
      const get = (token: string) =>
        ctx.app.inject({ method: 'GET', url: path, headers: { cookie: token } })
      expect((await get('')).statusCode).toBe(401)
      const member = 'better-auth.session_token=member-cookie'
      expect((await get(member)).statusCode).toBe(404)
      const db = drizzle({ client: harness.pg })
      const roleId = randomUUID()
      await db.insert(roles).values({
        id: roleId,
        code: 'avatar_reader',
        name: '用户查看',
        permissions: ['user:read'],
        dataScope: 'SELF_ONLY',
      })
      await db.insert(userRoles).values({ userId: MEMBER_USER_ID, roleId })
      expect((await get(member)).statusCode).toBe(404)
      await db.update(roles).set({ dataScope: 'ALL' }).where(eq(roles.id, roleId))
      const visible = await get(member)
      expect(visible.statusCode).toBe(200)
      expect(visible.rawPayload).toEqual(bytes)
      const listing = await ctx.rpcCall<{ items: Array<{ id: string; avatarUrl?: string }> }>(
        'admin/users/list',
        { page: 1, pageSize: 50 },
      )
      expect(listing.data?.items.find((item) => item.id === ADMIN_USER_ID)?.avatarUrl).toBe(path)
      await db.delete(userRoles).where(eq(userRoles.roleId, roleId))
      expect((await get(member)).statusCode).toBe(404)
      expect(
        (await ctx.app.inject({ method: 'GET', url: '/api/avatars/bad/bad', headers: { cookie } }))
          .statusCode,
      ).toBe(404)
      const image = await get(cookie)
      expect(image.statusCode).toBe(200)
      expect(image.rawPayload).toEqual(bytes)
      expect(image.headers['content-type']).toBe('image/webp')
      const second = await updateAvatar(bytes)
      expect(second.statusCode).toBe(200)
      expect((await get(cookie)).statusCode).toBe(404)
      expect(
        (
          await ctx.rpcCall<{ avatarUrl: string | null }>('admin/auth/updateProfile', {
            avatarWebp: null,
          })
        ).data?.avatarUrl,
      ).toBeNull()
      expect(await readAvatar()).toBeNull()
      const storage = await ctx.runtime.runPromise(StorageService)
      const key = path.slice('/api/'.length)
      expect(await ctx.runtime.runPromise(storage.headObject(key))).not.toBeNull()
      expect((await ctx.runtime.runPromise(collectStaleStorageObjects())).processed).toBe(2)
      expect(await ctx.runtime.runPromise(storage.headObject(key))).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  // 未安装部门模块时无法验证部门归属与跨部门可见性，在测试报告中显式标记跳过。
  it.skipIf(!hasDepartmentScope)(
    '角色扩展到下级部门时仍看不到兄弟部门用户',
    async ({ harness }) => {
      const ctx = await buildFullSliceApp(harness)

      try {
        // 子部门要继承完整路径，存在子部门或成员时不能删除父部门。
        const subDept = await ctx.rpcCall<{ id: string; ancestors: string }>(
          'admin/departments/create',
          {
            parentId: DEPT_ENG_ID,
            code: 'platform',
            name: '基础架构组',
          },
        )
        expect(subDept.statusCode).toBe(200)
        expect(subDept.data?.ancestors).toBe(`/${DEPT_ROOT_ID}/${DEPT_ENG_ID}`)

        const deleteParentRes = await ctx.rpcCall('admin/departments/remove', { id: DEPT_ENG_ID })
        expect(deleteParentRes.statusCode).toBe(422)

        // 权限点必须在契约中声明。
        const badRole = await ctx.rpcCall('admin/roles/create', {
          code: 'bad_role',
          name: '非法角色',
          permissions: ['nonexistent:action'],
        })
        expect(badRole.statusCode).toBe(400)

        const createdRole = await ctx.rpcCall<{ id: string }>('admin/roles/create', {
          code: 'dept_lead',
          name: '部门主管',
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read', 'audit:read', 'export:read', 'export:create'],
        })
        expect(createdRole.statusCode).toBe(200)

        // 在研发中心的子部门和兄弟部门各建一位用户，区分两种可见范围。
        const otherDept = await ctx.rpcCall<{ id: string }>('admin/departments/create', {
          parentId: DEPT_ROOT_ID,
          code: 'finance',
          name: '财务部',
        })
        expect(otherDept.statusCode).toBe(200)

        const financeUser = await ctx.rpcCall<{ id: string }>('admin/users/create', {
          name: '财务专员',
          email: 'finance@verluma.dev',
          username: 'finance_user',
          password: 'RoleFixture!2026',
          departmentId: otherDept.data!.id,
        })
        expect(financeUser.statusCode).toBe(200)

        const subDeptUser = await ctx.rpcCall<{ id: string }>('admin/users/create', {
          name: '架构工程师',
          email: 'arch@verluma.dev',
          username: 'arch_user',
          password: 'RoleFixture!2026',
          departmentId: subDept.data!.id,
          departmentRoleIds: [createdRole.data!.id],
        })
        expect(subDeptUser.statusCode).toBe(200)

        const allRoles = await ctx.rpcCall<{ items: Array<{ id: string; code: string }> }>(
          'admin/roles/list',
          { page: 1, pageSize: 20 },
        )
        const memberRole = allRoles.data!.items.find((r) => r.code === 'member')!

        // 内置角色（dept_manager 无关联用户）：删除由 is_system 条件 SQL 拒绝，返回 409 而非 422
        const builtinRole = allRoles.data!.items.find((r) => r.code === 'dept_manager')!
        const removeBuiltin = await ctx.rpcCall('admin/roles/remove', { id: builtinRole.id })
        expect(removeBuiltin.statusCode).toBe(409)
        expect(JSON.stringify(removeBuiltin.body ?? {})).toContain('IMMUTABLE_RESOURCE')

        // 内置角色的权限由系统维护。
        const lockedMemberAuthz = await ctx.rpcCall('admin/roles/update', {
          id: memberRole.id,
          permissions: ['user:read'],
        })
        expect(lockedMemberAuthz.statusCode).toBe(409)
        expect(JSON.stringify(lockedMemberAuthz.body ?? {})).toContain('IMMUTABLE_RESOURCE')

        // 不改内置角色，改为新建自定义角色并分配给研发成员，验证 DEPT_ONLY 行级范围
        const deptReaderRole = await ctx.rpcCall<{ id: string }>('admin/roles/create', {
          code: 'eng_dept_reader',
          name: '研发部门只读',
          dataScope: 'DEPT_ONLY',
          permissions: ['user:read'],
        })
        expect(deptReaderRole.statusCode).toBe(200)
        const assignedReader = await ctx.rpcCall('admin/users/assignRoles', {
          id: MEMBER_USER_ID,
          departmentId: DEPT_ENG_ID,
          addRoleIds: [deptReaderRole.data!.id],
          removeRoleIds: [],
        })
        expect(assignedReader.statusCode).toBe(200)

        // 研发成员（member 内置 SELF_ONLY + 自定义 DEPT_ONLY）仅能看到本部门成员，不可见子部门与兄弟部门
        const deptOnlyUsers = await ctx.rpcCall<{ items: Array<{ email: string }> }>(
          'admin/users/list',
          { page: 1, pageSize: 50 },
          'better-auth.session_token=member-cookie',
        )
        expect(deptOnlyUsers.statusCode).toBe(200)
        const deptOnlyEmails = deptOnlyUsers.data!.items.map((u) => u.email)
        expect(deptOnlyEmails).toContain('member@verluma.dev')
        expect(deptOnlyEmails).not.toContain('arch@verluma.dev')
        expect(deptOnlyEmails).not.toContain('finance@verluma.dev')

        // 将自定义角色数据范围提升至 DEPT_AND_CHILDREN 后，可穿透看到子部门（基础架构组）成员，仍绝不可见财务部成员
        const promotedReader = await ctx.rpcCall('admin/roles/update', {
          id: deptReaderRole.data!.id,
          dataScope: 'DEPT_AND_CHILDREN',
        })
        expect(promotedReader.statusCode).toBe(200)

        const deptAndChildrenUsers = await ctx.rpcCall<{ items: Array<{ email: string }> }>(
          'admin/users/list',
          { page: 1, pageSize: 50 },
          'better-auth.session_token=member-cookie',
        )
        expect(deptAndChildrenUsers.statusCode).toBe(200)
        const emails = deptAndChildrenUsers.data!.items.map((u) => u.email)
        expect(emails).toContain('member@verluma.dev')
        expect(emails).toContain('arch@verluma.dev')
        expect(emails).not.toContain('finance@verluma.dev')
      } finally {
        await ctx.close()
      }
    },
  )

  it('撤销用户会话后会话失效，审计详情保留撤销前的快照', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    try {
      const seededSessionId = randomUUID()
      await ctx.runtime.runPromise(
        Effect.gen(function* () {
          const sessionStore = yield* SessionStoreService
          yield* sessionStore.seedSession({
            id: seededSessionId,
            userId: MEMBER_USER_ID,
            token: 'sess-token-member-live',
            ipAddress: '10.0.0.88',
            userAgent: 'Chrome/131 Windows',
            expiresAt: ctx.sessionExpiry,
          })
        }),
      )

      const sessionList = await ctx.rpcCall<{ items: Array<{ id: string; ipAddress: string }> }>(
        'admin/users/listSessions',
        { id: MEMBER_USER_ID },
      )
      expect(sessionList.statusCode).toBe(200)
      expect(sessionList.data!.items.some((s) => s.id === seededSessionId)).toBe(true)

      const kicked = await ctx.rpcCall<{ id: string; revoked: boolean }>(
        'admin/users/revokeSession',
        {
          id: MEMBER_USER_ID,
          sessionId: seededSessionId,
        },
      )
      expect(kicked.statusCode).toBe(200)
      expect(kicked.data).toEqual({ id: seededSessionId, revoked: true })
      const remaining = await ctx.runtime.runPromise(
        Effect.gen(function* () {
          const sessionStore = yield* SessionStoreService
          return yield* sessionStore.findSessionById(seededSessionId)
        }),
      )
      expect(remaining).toBeNull()

      // 列表只返回摘要，按同一条审计 ID 获取撤销会话前的快照。
      const audits = await ctx.rpcCall<{
        items: Array<{ id: string; action: string }>
      }>('admin/auditLogs/list', { page: 1, pageSize: 20, action: 'user:revoke-session' })
      expect(audits.statusCode).toBe(200)
      const audit = audits.data!.items[0]!
      expect(audit.action).toBe('user:revoke-session')
      expect(audit).not.toHaveProperty('beforeSnapshot')
      expect(audit).not.toHaveProperty('afterSnapshot')
      const detail = await ctx.rpcCall<{
        id: string
        beforeSnapshot: Record<string, unknown> | null
      }>('admin/auditLogs/getById', { id: audit.id })
      expect(detail.statusCode).toBe(200)
      expect(detail.data!.id).toBe(audit.id)
      expect(detail.data!.beforeSnapshot).toMatchObject({
        sessionId: seededSessionId,
        ipAddress: '10.0.0.88',
      })
    } finally {
      await ctx.close()
    }
  })

  it('导出结果可下载且只通知一次，巡检能区分待派发和执行中超时', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    const pgDb = drizzle({ client: harness.pg })
    try {
      const sseMessages: SseEventMessage[] = []
      await ctx.runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sseHub = yield* SseHubService
            const hatchetSvc = yield* HatchetService
            const unsubscribe = yield* Effect.acquireRelease(
              Effect.sync(() => sseHub.subscribe(ADMIN_USER_ID, (msg) => sseMessages.push(msg))),
              (stop) => Effect.sync(() => stop?.()),
            )
            expect(unsubscribe).toBeTypeOf('function')
            yield* hatchetSvc.startWorker({
              workerName: 'test-export-worker',
              tasks: createExportHatchetTasks(),
              runtime: ctx.runtime,
              wideEventSink: ctx.wideEventSink,
            })

            const [format] = yield* transferFormats
            expect(format).toBeDefined()
            const createdJob = yield* Effect.promise(() =>
              ctx.rpcCall<{ id: string; status: string }>('admin/exports/create', {
                format,
                jobType: 'params',
                filters: { isPublic: true, keyword: 'site_name' },
              }),
            )
            expect(createdJob.statusCode).toBe(202)
            expect(createdJob.data?.status).toBe('pending')

            const exportJobEnqueued = ctx.stubHatchet.controller.enqueued.find(
              (job) => job.taskName === EXPORT_FILE_TASK,
            )
            expect(exportJobEnqueued).toBeDefined()

            const workerOut = yield* Effect.promise(() =>
              ctx.stubHatchet.controller.executeRegisteredTask(
                exportJobEnqueued!.taskName,
                exportJobEnqueued!.input,
              ),
            )
            expect(workerOut).toMatchObject({ outcome: 'succeeded', rowCount: 1 })
            expect(exportJobEnqueued!.input['outboxEventId']).toEqual(expect.any(String))
            const duplicate = yield* Effect.promise(() =>
              ctx.stubHatchet.controller.executeRegisteredTask(
                exportJobEnqueued!.taskName,
                exportJobEnqueued!.input,
              ),
            )
            expect(duplicate).toMatchObject({ outcome: 'skipped' })

            // SSE 已收到 export.completed 通知
            expect(sseMessages).toHaveLength(1)
            expect(sseMessages[0]?.event).toBe('export.completed')
            expect(sseMessages[0]?.data).toMatchObject({
              jobId: createdJob.data!.id,
              jobType: 'params',
              rowCount: 1,
            })

            // 预签名私有下载可用
            const dl = yield* Effect.promise(() =>
              ctx.rpcCall<{ downloadUrl: string; filename: string }>(
                'admin/exports/presignDownload',
                { id: createdJob.data!.id },
              ),
            )
            expect(dl.statusCode).toBe(200)
            expect(dl.data?.filename).toMatch(/^params-export-/)
            expect(dl.data?.filename.endsWith('.' + format)).toBe(true)
            expect(dl.data?.downloadUrl).toContain('X-Stub-Sign=download')

            // 兜底巡检：超时 pending 任务重新派发，无法确认调度状态时保留 running 任务
            const staleTime = Temporal.Instant.from('2020-01-01T00:00:00Z')
            const deadlineAt = Temporal.Instant.fromEpochMilliseconds(
              yield* Clock.currentTimeMillis,
            ).add({ hours: 1 })
            const policy = yield* transferPolicy('params')
            const [stalePending, stuckRunning] = yield* Effect.promise(() =>
              pgDb
                .insert(exportJobs)
                .values([
                  {
                    ownerId: ADMIN_USER_ID,
                    jobType: 'params',
                    protocolVersion: 1,
                    deadlineAt,
                    policy,
                    status: 'pending',
                    createdBy: ADMIN_USER_ID,
                    updatedBy: ADMIN_USER_ID,
                    createdAt: staleTime,
                    updatedAt: staleTime,
                  },
                  {
                    ownerId: ADMIN_USER_ID,
                    jobType: 'params',
                    protocolVersion: 1,
                    deadlineAt,
                    policy,
                    status: 'running',
                    createdBy: ADMIN_USER_ID,
                    updatedBy: ADMIN_USER_ID,
                    createdAt: staleTime,
                    updatedAt: staleTime,
                  },
                ])
                .returning(),
            )
            const reconcileOut = yield* Effect.promise(() =>
              ctx.stubHatchet.controller.executeRegisteredTask(EXPORT_RECONCILE_TASK, {}),
            )
            expect(reconcileOut).toMatchObject({
              redispatchedCount: 1,
              failedStuckCount: 0,
            })
            expect(
              ctx.stubHatchet.controller.enqueued.some(
                (job) =>
                  job.taskName === EXPORT_FILE_TASK && job.input.exportJobId === stalePending!.id,
              ),
            ).toBe(true)
            const stuckAfter = yield* Effect.promise(() =>
              ctx.rpcCall<{ status: string }>('admin/exports/getById', { id: stuckRunning!.id }),
            )
            expect(stuckAfter.statusCode).toBe(200)
            expect(stuckAfter.data?.status).toBe('running')

            // 窗口分页越界页码仍返回准确 total
            const outOfRange = yield* Effect.promise(() =>
              ctx.rpcCall<{ items: unknown[]; pagination: { total: number } }>(
                'admin/exports/list',
                { page: 99, pageSize: 10 },
              ),
            )
            expect(outOfRange.statusCode).toBe(200)
            expect(outOfRange.data?.items).toEqual([])
            expect(outOfRange.data?.pagination.total).toBe(3)
          }),
        ),
      )
    } finally {
      await ctx.close()
    }
  })

  it('公开路由免认证，受保护路由区分未登录和禁用账号', async ({ harness }) => {
    const ctx = await buildFullSliceApp(harness)
    const pgDb = drizzle({ client: harness.pg })

    try {
      // 1. auth.me 直接依赖 CurrentActor 读取主体 id，验证中间件/拦截器已正确注入
      const me = await ctx.rpcCall<{ user: { id: string } }>('admin/auth/me', {})
      expect(me.statusCode).toBe(200)
      expect(me.data?.user.id).toBe(ADMIN_USER_ID)

      // 2. 未携带会话访问已认证路由 -> 401 UNAUTHORIZED
      const anonymous = await ctx.rpcCall('admin/dicts/list', { page: 1, pageSize: 10 }, '')
      expect(anonymous.statusCode).toBe(401)
      expect(JSON.stringify(anonymous.body ?? {})).toContain('UNAUTHORIZED')

      // 3. 会话主体被禁用 -> 403 ACCOUNT_DISABLED
      await pgDb.update(users).set({ status: 'disabled' }).where(eq(users.id, MEMBER_USER_ID))
      const disabled = await ctx.rpcCall(
        'admin/dicts/list',
        { page: 1, pageSize: 10 },
        'better-auth.session_token=member-cookie',
      )
      expect(disabled.statusCode).toBe(403)
      expect(JSON.stringify(disabled.body ?? {})).toContain('ACCOUNT_DISABLED')

      // 4. 公开路由不挂认证中间件，无会话也正常返回
      const publicList = await ctx.rpcCall<{ items: unknown[] }>('public/params/list', {}, '')
      expect(publicList.statusCode).toBe(200)
      expect(Array.isArray(publicList.data?.items)).toBe(true)
    } finally {
      await ctx.close()
    }
  })
})
