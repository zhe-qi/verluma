import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createHttpApp } from '#http/app'
import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { EnvService, parseEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { SessionStoreService } from '#infra/session-store'
import { buildRandomObjectKey } from '#infra/storage.layer'
import { createAppRouters } from '#router'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  authLayerStub,
  createHatchetStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import { exportJobs, importJobs, resources, roles, userRoles, users } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { buildUtf8BomCsv } from './exports/logic.ts'
import { EXPORT_GENERATE_CSV_TASK, EXPORT_RECONCILE_TASK } from './exports/service.ts'
import { createTasks as createExportHatchetTasks } from './exports/tasks.ts'

const ADMIN_USER_ID = '0195b4e2-0000-7000-8000-000000000201'
const MEMBER_USER_ID = '0195b4e2-0000-7000-8000-000000000202'
const DEPT_ROOT_ID = '0195b4e2-0000-7000-8000-000000000001'
const DEPT_ENG_ID = '0195b4e2-0000-7000-8000-000000000002'

describe('Step 9 黄金垂直切片全链路集成测试（dicts/params/resources/departments/roles/users/audit/exports）', () => {
  let harness: PgliteTestHarness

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
    LOG_LEVEL: 'info',
  })

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  async function buildFullSliceApp(importReaderId?: string) {
    const stubHatchet = createHatchetStub()
    const redisLayer = redisLayerStub()
    const authzLayer = AuthzService.layer.pipe(Layer.provide(redisLayer))
    const auditLayer = AuditService.layerLive.pipe(Layer.provide(harness.dbLayer))
    const storageLayer = storageLayerStub()
    const sessionStoreLayer = SessionStoreService.layer.pipe(Layer.provide(redisLayer))
    const sseHubLayer = SseHubService.layer()

    const appLayer = Layer.mergeAll(
      Layer.succeed(EnvService, env),
      harness.dbLayer,
      redisLayer,
      sessionStoreLayer,
      authzLayer,
      auditLayer,
      storageLayer,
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
      routers: createAppRouters(),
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

  it('导入专员可列出自己的任务和下载报告，导出读权限仍独立校验', async () => {
    const db = drizzle({ client: harness.pg })
    const readerId = randomUUID()
    const roleId = randomUUID()
    const reportId = randomUUID()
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
        objectKey: buildRandomObjectKey(1_700_000_000_000, 'imports/reports'),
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
        originalFilename: 'readers.xlsx',
        sourceObjectKey: 'imports/sources/reader.xlsx',
        sourceEtag: 'fixture-etag',
        errorResourceId: reportId,
      })
    })
    const ctx = await buildFullSliceApp(readerId)
    try {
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
      expect((await ctx.rpcCall('admin/exports/list', {}, cookie)).statusCode).toBe(403)
    } finally {
      await ctx.close()
    }
  })

  it('严格导出入口拒绝无效筛选且不创建任务', async () => {
    const ctx = await buildFullSliceApp()
    try {
      const db = drizzle({ client: harness.pg })
      const before = await db.select({ id: exportJobs.id }).from(exportJobs)
      const responses = await Promise.all(
        [{ departmentId: 'invalid' }, { status: 'invalid' }, { roleId: randomUUID() }].map(
          (filters) =>
            ctx.rpcCall('admin/exports/createUsers', { filters, format: 'csv', columns: ['name'] }),
        ),
      )
      expect(responses.map(({ statusCode }) => statusCode)).toEqual([400, 400, 400])
      expect(await db.select({ id: exportJobs.id }).from(exportJobs)).toEqual(before)
    } finally {
      await ctx.close()
    }
  })

  it('dicts / params（含值类型校验、只读保护与 Cursor 分页）/ resources（双预签名 + 原子 confirm 409）全链路打通', async () => {
    const ctx = await buildFullSliceApp()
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
      const readonlyParam = await ctx.rpcCall<{ id: string }>('admin/params/create', {
        key: 'sys.locked',
        name: '只读配置',
        value: '1',
        valueType: 'number',
        isReadonly: true,
      })
      expect(readonlyParam.statusCode).toBe(200)

      const updateReadonly = await ctx.rpcCall('admin/params/update', {
        id: readonlyParam.data!.id,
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

      // 4. 头像直传安全收敛（B4/M15）：可信转码上线前 presign 一律 422，auth.me 回退默认头像（null）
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
    } finally {
      await ctx.close()
    }
  })

  // 未安装部门模块时无法验证部门归属与跨部门可见性，在测试报告中显式标记跳过。
  it.skipIf(!hasDepartmentScope)('部门范围、会话撤销、审计详情与异步导出全链路', async () => {
    const ctx = await buildFullSliceApp()
    const pgDb = drizzle({ client: harness.pg })

    try {
      // 1. Departments：创建子部门验证物化路径 + 删除含子部门/成员部门必须 422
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

      // 2. Roles：契约层 `PermissionSchema` 在入站校验即拒绝非法权限点（400）；合法角色创建并分配给新用户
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

      // 创建一个属于“基础架构组”（研发中心子部门）的测试用户，验证 member(DEPT_AND_CHILDREN) 与其他独立部门的数据范围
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
        password: 'Password123!',
        departmentId: otherDept.data!.id,
      })
      expect(financeUser.statusCode).toBe(200)

      const subDeptUser = await ctx.rpcCall<{ id: string }>('admin/users/create', {
        name: '架构工程师',
        email: 'arch@verluma.dev',
        username: 'arch_user',
        password: 'Password123!',
        departmentId: subDept.data!.id,
        roleIds: [createdRole.data!.id],
      })
      expect(subDeptUser.statusCode).toBe(200)

      // 研发成员（member，默认 DEPT_ONLY）授予 user:read 后仅能看到本部门成员，不可见子部门与兄弟部门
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

      // M7：内置角色授权字段锁定，直接篡改 member 的 permissions 必须 409 IMMUTABLE_RESOURCE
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
      const assignedReader = await ctx.rpcCall('admin/roles/assignMembers', {
        id: deptReaderRole.data!.id,
        userIds: [MEMBER_USER_ID],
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

      // 3. 在线会话管理：写入 Redis 会话 → 查询用户在线会话 → 管理员强制踢人下线
      const seededSessionId = randomUUID()
      await ctx.runtime.runPromise(
        Effect.gen(function* () {
          const sessionStore = yield* SessionStoreService
          yield* sessionStore.seedSession({
            id: seededSessionId,
            userId: financeUser.data!.id,
            token: 'sess-token-finance-live',
            ipAddress: '10.0.0.88',
            userAgent: 'Chrome/131 Windows',
            expiresAt: ctx.sessionExpiry,
          })
        }),
      )

      const sessionList = await ctx.rpcCall<{ items: Array<{ id: string; ipAddress: string }> }>(
        'admin/users/listSessions',
        { id: financeUser.data!.id },
      )
      expect(sessionList.statusCode).toBe(200)
      expect(sessionList.data!.items.some((s) => s.id === seededSessionId)).toBe(true)

      const kicked = await ctx.rpcCall<{ id: string; revoked: boolean }>(
        'admin/users/revokeSession',
        {
          id: financeUser.data!.id,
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

      // 4. 列表只返回摘要，按同一条审计 ID 获取撤销会话前的快照。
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

      // 5. 异步 CSV 导出一条龙：create -> Hatchet 生成 UTF-8 BOM CSV -> 私有资源 -> SSE 推完成通知 -> 预签名下载
      const csvCheck = buildUtf8BomCsv(['标题', '公式'], [['中文', '=SUM(A1:A2)']])
      expect([...csvCheck.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
      expect(new TextDecoder().decode(csvCheck)).toContain("'=SUM(A1:A2)")

      const sseMessages: SseEventMessage[] = []
      const sseHub = await ctx.runtime.runPromise(
        Effect.gen(function* () {
          return yield* SseHubService
        }),
      )
      const unsubscribe = sseHub.subscribe(ADMIN_USER_ID, (msg) => {
        sseMessages.push(msg)
      })

      const hatchetSvc = await ctx.runtime.runPromise(
        Effect.gen(function* () {
          return yield* HatchetService
        }),
      )

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* hatchetSvc.startWorker({
              workerName: 'test-export-worker',
              tasks: createExportHatchetTasks(),
              runtime: ctx.runtime,
              wideEventSink: ctx.wideEventSink,
            })

            const createdJob = yield* Effect.promise(() =>
              ctx.rpcCall<{ id: string; status: string }>('admin/exports/create', {
                jobType: 'params',
                filters: { isPublic: true, keyword: 'site_name' },
              }),
            )
            expect(createdJob.statusCode).toBe(200)
            expect(createdJob.data?.status).toBe('pending')

            const exportJobEnqueued = ctx.stubHatchet.controller.enqueued.find(
              (job) => job.taskName === EXPORT_GENERATE_CSV_TASK,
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
            expect(dl.data?.filename).toMatch(/^params-export-.*\.csv$/)
            expect(dl.data?.downloadUrl).toContain('X-Stub-Sign=download')

            // 兜底巡检：超时 pending 任务重新派发，卡死 running 任务自动标记 failed
            const staleTime = Temporal.Instant.from('2020-01-01T00:00:00Z')
            const [stalePending, stuckRunning] = yield* Effect.promise(() =>
              pgDb
                .insert(exportJobs)
                .values([
                  {
                    ownerId: ADMIN_USER_ID,
                    jobType: 'params',
                    status: 'pending',
                    createdBy: ADMIN_USER_ID,
                    updatedBy: ADMIN_USER_ID,
                    createdAt: staleTime,
                    updatedAt: staleTime,
                  },
                  {
                    ownerId: ADMIN_USER_ID,
                    jobType: 'params',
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
              failedStuckCount: 1,
            })
            expect(
              ctx.stubHatchet.controller.enqueued.some(
                (job) =>
                  job.taskName === EXPORT_GENERATE_CSV_TASK &&
                  job.input.exportJobId === stalePending!.id,
              ),
            ).toBe(true)
            const stuckAfter = yield* Effect.promise(() =>
              ctx.rpcCall<{ status: string }>('admin/exports/getById', { id: stuckRunning!.id }),
            )
            expect(stuckAfter.statusCode).toBe(200)
            expect(stuckAfter.data?.status).toBe('failed')

            // 窗口分页越界页码仍返回准确 total
            const outOfRange = yield* Effect.promise(() =>
              ctx.rpcCall<{ items: unknown[]; pagination: { total: number } }>(
                'admin/exports/list',
                { page: 99, pageSize: 10 },
              ),
            )
            expect(outOfRange.statusCode).toBe(200)
            expect(outOfRange.data?.items).toEqual([])
            expect(outOfRange.data?.pagination.total).toBeGreaterThanOrEqual(3)
          }),
        ),
      )

      unsubscribe?.()
    } finally {
      await ctx.close()
    }
  })

  it('认证中间件注入 CurrentActor：已认证路由可用、未登录 401、禁用账号 403、公开路由免认证', async () => {
    const ctx = await buildFullSliceApp()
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
      await pgDb.update(users).set({ status: 'active' }).where(eq(users.id, MEMBER_USER_ID))
      await ctx.close()
    }
  })
})
