import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'

import { verifyPassword } from 'better-auth/crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { EnvService } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { StorageService } from '#infra/storage.layer'
import { CsvService } from '#infra/table-capabilities'
import { transferPolicy } from '#infra/transfer-policy'
import { readSpreadsheet, writeSpreadsheet } from '#infra/transfer-sheet'
import { WebhookService } from '#infra/webhook.layer'
import { resolveDataScope } from '#shared/data-scope/plan'
import { createModuleRegistry, ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  auditLayerStub,
  hatchetLayerStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import { insertTestUsersAsync } from '#testing/user-membership'
import { AdminUserSchema, CreateUsersExportInputSchema } from '@verluma/contract'
import {
  accounts,
  auditLogs,
  departmentLeaders,
  exportJobs,
  loginLogs,
  importJobs,
  resources,
  roleDepartments,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleRegistry } from '../composition/modules.gen.ts'
import { cleanupExpiredLogs, listLoginLogs } from './audit-logs/service.ts'
import { changePassword, updateProfile } from './auth/service.ts'
import { listDepartments, updateDepartment } from './departments/service.ts'
import {
  createExportJob,
  createUsersListExportJob,
  executeExportJob,
  presignExportDownload,
} from './exports/service.ts'
import { USER_IMPORT_HEADERS } from './imports/logic.ts'
import { createImportSourceTicketRepo } from './imports/repo.ts'
import {
  confirmImport,
  downloadImportTemplate,
  getImportJobById,
  listImportIssues,
  listImportJobs,
  preflightImport,
  presignImportErrorReportDownload,
} from './imports/service.ts'
import { executeImportJob } from './imports/tasks.ts'
import { listResources, presignResourceDownload, removeResource } from './resources/service.ts'
import {
  assignRoleMembers,
  createRole,
  listRoleMembers,
  removeRoleMembers,
} from './roles/service.ts'
import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  createUser,
  removeUser,
  resetUserPassword,
  revokeUserSession,
  updateUser,
} from './users/service.ts'

const ADMIN_USER_ID = '0195b4e2-0000-7000-8000-000000000201'
const MEMBER_USER_ID = '0195b4e2-0000-7000-8000-000000000202'
const DEPT_ROOT_ID = '0195b4e2-0000-7000-8000-000000000001'
const DEPT_RD_ID = '0195b4e2-0000-7000-8000-000000000002'
const DEPT_OPS_ID = '0195b4e2-0000-7000-8000-000000000003'

const adminActor: AuthenticatedUser = {
  id: ADMIN_USER_ID,
  email: 'admin@verluma.dev',
  name: '系统超管',
  departmentId: DEPT_ROOT_ID,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const CROSS_DEPT_CUSTOM_ROLE_CODE = 'cross_dept_custom_role'
const defaults = parseEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
const envLayer = EnvService.layer({
  ...defaults,
  NODE_ENV: 'test',
  ADMIN_ORIGIN: 'http://localhost:3000',
})
const IMPORT_PASSWORD = 'ImportPass#1234'

describe('系统域全链路闭环集成测试（PGlite + 真实迁移 + 真实种子 + Cedar WASM）', () => {
  let harness: PgliteTestHarness
  let rdImportManagerId = ''
  let rdImportManagerActor: AuthenticatedUser
  const identitiesBeforeDelete = new Map<
    string,
    { email: string | null; username: string | null }
  >()
  const storageLayer = storageLayerStub()
  const csvRuntime = ManagedRuntime.make(CsvService.layer)
  let csvLayer: Layer.Layer<CsvService>
  let redisLayer: Layer.Layer<RedisService>
  let sessionStoreLayer: Layer.Layer<SessionStoreService>

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    csvLayer = Layer.succeed(CsvService, await csvRuntime.runPromise(CsvService))
    const redis = await Effect.runPromise(Effect.provide(RedisService, redisLayerStub()))
    redisLayer = Layer.succeed(RedisService, redis)
    const sessionStore = await Effect.runPromise(
      Effect.provide(
        SessionStoreService,
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      ),
    )
    sessionStoreLayer = Layer.succeed(SessionStoreService, sessionStore)
    const pgDb = drizzle({ client: harness.pg })
    await seedDatabase(pgDb)

    // 预置研发部导入主管（DEPT_AND_CHILDREN 仅可见 RD）与一个绑定 OPS 的越权 CUSTOM 角色，
    // 供「同部门低权隔离」与「非超管越权授予自定义部门」两组闭环断言复用
    const managerRoleId = randomUUID()
    const crossDeptCustomRoleId = randomUUID()
    rdImportManagerId = randomUUID()

    await pgDb.insert(roles).values([
      {
        id: managerRoleId,
        code: 'rd_import_manager',
        name: '研发导入主管',
        description: '仅可管理研发部数据并执行用户导入',
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: [
          'import:create',
          'import:read',
          'export:create',
          'export:read',
          'user:write',
          'user:read',
          'resource:read',
          'resource:write',
        ],
        status: 'active',
      },
      {
        id: crossDeptCustomRoleId,
        code: CROSS_DEPT_CUSTOM_ROLE_CODE,
        name: '跨部门自定义角色',
        description: '绑定运营中心的自定义数据范围角色',
        dataScope: 'CUSTOM',
        permissions: ['user:read'],
        status: 'active',
      },
    ])
    await pgDb
      .insert(roleDepartments)
      .values({ roleId: crossDeptCustomRoleId, departmentId: DEPT_OPS_ID })
    await insertTestUsersAsync(pgDb, {
      id: rdImportManagerId,
      name: '研发导入主管',
      email: 'rd_import_manager@verluma.dev',
      emailVerified: true,
      username: 'rd_import_manager',
      displayUsername: 'rd_import_manager',
      departmentId: DEPT_RD_ID,
      status: 'active',
      isSuperAdmin: false,
    })
    await pgDb
      .insert(userRoles)
      .values({ userId: rdImportManagerId, roleId: managerRoleId, departmentId: DEPT_RD_ID })

    rdImportManagerActor = {
      id: rdImportManagerId,
      email: 'rd_import_manager@verluma.dev',
      name: '研发导入主管',
      departmentId: DEPT_RD_ID,
      isSuperAdmin: false,
      isDisabled: false,
      departmentIds: [DEPT_RD_ID],
      roles: [
        {
          id: managerRoleId,
          departmentId: DEPT_RD_ID,
          subtreeDepartmentIds: [DEPT_RD_ID],
          dataScope: 'DEPT_AND_CHILDREN',
          customDepartmentIds: [],
          scopeOverrides: [],
          code: 'rd_import_manager',
          permissions: [
            'import:create',
            'import:read',
            'export:create',
            'export:read',
            'user:write',
            'user:read',
            'resource:read',
            'resource:write',
          ],
        },
      ],
    }
  })

  afterAll(async () => {
    await csvRuntime.dispose()
    await harness.close()
  })

  function buildTestLayer(actor: AuthenticatedUser = adminActor, sessionId: string = randomUUID()) {
    const hatchetLayer = hatchetLayerStub()
    return Layer.mergeAll(
      harness.dbLayer,
      envLayer,
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      WebhookService.layer().pipe(Layer.provide([harness.dbLayer, hatchetLayer])),
      csvLayer,
      auditLayerStub(),
      AuthzService.layer.pipe(Layer.provide(redisLayer)),
      redisLayer,
      sessionStoreLayer,
      storageLayer,
      hatchetLayer,
      SseHubService.layer({ subscribeBroadcast: false }),
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(CurrentActor, actor),
      Layer.succeed(CurrentRequestContext, {
        traceId: 'trace-closed-loop',
        sessionId,
        ipAddress: '127.0.0.1',
        userAgent: 'vitest',
        authMode: 'cookie',
        user: actor,
      }),
    )
  }

  function runWithLayer<A, E>(
    effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof buildTestLayer>>>,
    actor: AuthenticatedUser = adminActor,
    sessionId?: string,
  ): Promise<A> {
    return Effect.runPromise(effect.pipe(Effect.provide(buildTestLayer(actor, sessionId))))
  }

  function buildImportCsv(rows: readonly string[]): string {
    return [USER_IMPORT_HEADERS.join(','), ...rows].join('\n')
  }

  async function uploadImportSource(
    content: string,
    actor: AuthenticatedUser = adminActor,
    file?: { name: string; mimeType: string; body: Uint8Array },
  ): Promise<string> {
    return runWithLayer(
      Effect.gen(function* () {
        const storage = yield* StorageService
        const body = file?.body ?? Buffer.from(content, 'utf8')
        const putRes = yield* storage.putObject({
          prefix: 'imports/sources',
          body,
          mimeType: file?.mimeType ?? 'text/csv',
        })
        // 与 presignImportUpload 保持同一契约：源文件必须先在 resources 登记 pending 上传凭证，
        // 否则 preflightImport 会因凭证缺失/归属不符拒绝认领
        yield* createImportSourceTicketRepo({
          objectKey: putRes.objectKey,
          originalName: file?.name ?? 'users-import.csv',
          mimeType: file?.mimeType ?? 'text/csv',
          sizeBytes: body.byteLength,
          ownerId: actor.id,
          departmentId: actor.departmentId,
        })
        return putRes.objectKey
      }),
      actor,
    )
  }

  async function preflight(
    source: { jobType: 'users'; sourceObjectKey: string; originalFilename: string },
    actor = adminActor,
  ) {
    const accepted = await runWithLayer(preflightImport(source), actor)
    expect(accepted).toMatchObject({ stage: 'preflight', status: 'pending' })
    await runWithLayer(
      executeImportJob('preflight', { importJobId: accepted.id, protocolVersion: 1 }, randomUUID()),
      actor,
    )
    const result = await runWithLayer(getImportJobById(accepted.id), actor)
    expect(result).toMatchObject({ stage: 'confirmation', status: 'pending' })
    const issues = await runWithLayer(
      listImportIssues({ id: accepted.id, page: 1, pageSize: 100 }),
      actor,
    )
    return { ...result, issues: issues.items }
  }

  async function completeImport(id: string, actor = adminActor) {
    const input = { importJobId: id, protocolVersion: 1 as const }
    const commit = await runWithLayer(executeImportJob('commit', input, randomUUID()), actor)
    if (commit.outcome === 'report') {
      await runWithLayer(executeImportJob('report', input, randomUUID()), actor)
    }
    const done = await runWithLayer(getImportJobById(id), actor)
    expect(done.stage).toBe('done')
    return { ...done, outcome: done.status }
  }

  async function runUserImport(actor: AuthenticatedUser, rows: readonly string[]) {
    const sourceObjectKey = await uploadImportSource(buildImportCsv(rows), actor)
    const { job, preview } = await confirmValidatedImport(sourceObjectKey, actor)
    const finished = await completeImport(job.id, actor)
    return { jobId: job.id, finished, preview }
  }

  async function confirmValidatedImport(
    sourceObjectKey: string,
    actor = adminActor,
    originalFilename = 'users-import.csv',
  ) {
    const source = { jobType: 'users' as const, sourceObjectKey, originalFilename }
    const preview = await preflight(source, actor)
    const job = await runWithLayer(
      confirmImport({
        id: preview.id,
        validationId: preview.validationId!,
        confirmedRows: preview.validatedRows!,
      }),
      actor,
    )
    return { job, preview }
  }

  async function readStorageObject(objectKey: string): Promise<Uint8Array> {
    const buffer = await runWithLayer(
      Effect.gen(function* () {
        const storage = yield* StorageService
        return yield* storage.getObject(objectKey)
      }),
    )
    if (!buffer) {
      throw new Error(`对象存储中不存在对象：${objectKey}`)
    }
    return buffer
  }

  async function findResourceObjectKey(resourceId: string): Promise<string> {
    const pgDb = drizzle({ client: harness.pg })
    const [row] = await pgDb.select().from(resources).where(eq(resources.id, resourceId))
    if (!row) {
      throw new Error(`未找到资源记录：${resourceId}`)
    }
    return row.objectKey
  }

  async function parseReport(buffer: Uint8Array, format: 'csv' | 'xlsx' = 'xlsx') {
    return runWithLayer(
      Effect.gen(function* () {
        const stored = yield* (yield* StorageService).putObject({
          prefix: 'imports/sources',
          mimeType: format === 'csv' ? 'text/csv' : XLSX_MIME_TYPE,
          body: buffer,
        })
        const headers: string[] = []
        const rows: string[][] = []
        yield* readSpreadsheet(
          {
            ...stored,
            versionId: stored.versionId ?? null,
            checksumSha256: createHash('sha256').update(buffer).digest('hex'),
            format,
            policy: yield* transferPolicy('imports'),
          },
          (batch) =>
            Effect.sync(() => {
              if (!headers.length) {
                headers.push(...batch.headers)
              }
              for (const row of batch.rows) {
                rows.push([...row.fields])
              }
            }),
        )
        return { headers, rows }
      }),
    )
  }

  it('用户与认证密码闭环：创建、强制改密、重置密码、个人资料、调岗与软删释放', async () => {
    const pgDb = drizzle({ client: harness.pg })

    const created = AdminUserSchema.parse(
      await runWithLayer(
        createUser({
          username: 'closed-loop-user',
          name: '闭环测试用户',
          password: 'InitPassword#123',
          mustChangePassword: true,
          departmentId: DEPT_RD_ID,
          roleIds: [],
          status: 'active',
        }),
      ),
    )

    expect(created.email).toBeNull()
    expect(created.username).toBe('closed-loop-user')

    const [userRow] = await pgDb.select().from(users).where(eq(users.id, created.id))
    expect(userRow?.mustChangePassword).toBe(true)

    const [accountRow] = await pgDb
      .select()
      .from(accounts)
      .where(and(eq(accounts.userId, created.id), eq(accounts.providerId, 'credential')))
    expect(accountRow?.password).toBeTruthy()
    expect(
      await verifyPassword({ password: 'InitPassword#123', hash: accountRow!.password! }),
    ).toBe(true)

    // 写入两条活跃会话，验证 changePassword 会吊销其他会话
    const currentSessionId = randomUUID()
    const otherSessionId = randomUUID()
    const nowMs = await runWithLayer(Clock.currentTimeMillis)
    const futureInstant = Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000)
    await runWithLayer(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        yield* sessionStore.seedSession({
          id: currentSessionId,
          userId: created.id,
          token: `tok-${currentSessionId}`,
          expiresAt: futureInstant,
        })
        yield* sessionStore.seedSession({
          id: otherSessionId,
          userId: created.id,
          token: `tok-${otherSessionId}`,
          expiresAt: futureInstant,
        })
      }),
    )

    const userActor: AuthenticatedUser = {
      id: created.id,
      email: null,
      name: '闭环测试用户',
      departmentId: DEPT_RD_ID,
      isSuperAdmin: false,
      isDisabled: false,
      roles: [],
    }

    await runWithLayer(
      changePassword({
        currentPassword: 'InitPassword#123',
        newPassword: 'ChangedPass#456',
        revokeOtherSessions: true,
      }),
      userActor,
      currentSessionId,
    )

    const [afterChangeUser] = await pgDb.select().from(users).where(eq(users.id, created.id))
    expect(afterChangeUser?.mustChangePassword).toBe(false)
    expect(afterChangeUser?.sessionEpoch).toBe(userRow!.sessionEpoch + 1)
    const [changedCredential] = await pgDb
      .select({ password: accounts.password })
      .from(accounts)
      .where(eq(accounts.id, accountRow!.id))
    const changedHash = changedCredential!.password!
    expect(await verifyPassword({ password: 'ChangedPass#456', hash: changedHash })).toBe(true)
    expect(await verifyPassword({ password: 'InitPassword#123', hash: changedHash })).toBe(false)

    const remainingSessionsAfterChange = await runWithLayer(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        return yield* sessionStore.listUserSessions(created.id)
      }),
    )
    expect(remainingSessionsAfterChange.map((s) => s.session.id)).toEqual([currentSessionId])

    // 管理员重置密码 -> 置回 mustChangePassword = true 并吊销全部会话
    await runWithLayer(
      resetUserPassword({
        id: created.id,
        newPassword: 'AdminReset#7890',
        mustChangePassword: true,
      }),
    )

    const [afterResetUser] = await pgDb.select().from(users).where(eq(users.id, created.id))
    expect(afterResetUser?.mustChangePassword).toBe(true)
    expect(afterResetUser?.sessionEpoch).toBe(afterChangeUser!.sessionEpoch + 1)
    const remainingAfterReset = await runWithLayer(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        return yield* sessionStore.listUserSessions(created.id)
      }),
    )
    expect(remainingAfterReset).toHaveLength(0)

    // 使用管理员重置后的密码通过真实认证入口登录，并核对业务会话适配器。
    const origin = 'http://localhost:3000'
    const auth = await Effect.runPromise(
      AuthService.pipe(
        Effect.provide(
          AuthService.layerLive({
            NODE_ENV: 'test',
            APP_PUBLIC_URL: origin,
            ADMIN_ORIGIN: origin,
            BETTER_AUTH_URL: origin,
            BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
          }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, sessionStoreLayer))),
        ),
      ),
    )
    const signIn = async (username: string | null, password: string) => {
      const response = await auth.handler(
        new Request(origin + '/api/auth/sign-in/username', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify({ username, password }),
        }),
      )
      expect(response.status).toBe(200)
      return auth.getSessionBearerOnly(
        new Headers({ authorization: 'Bearer ' + response.headers.get('set-auth-token') }),
      )
    }
    const readSession = await signIn(created.username, 'AdminReset#7890')
    const session = await Effect.runPromise(readSession)
    expect(session).toMatchObject({ userId: created.id, email: null })

    // 管理员重置密码后，当前会话须先完成强制改密，才能更新个人资料。
    await runWithLayer(
      changePassword({
        currentPassword: 'AdminReset#7890',
        newPassword: 'AfterReset#1234',
        revokeOtherSessions: true,
      }),
      userActor,
      session!.sessionId,
    )
    const updatedProfile = await runWithLayer(
      updateProfile({
        name: '闭环用户已改名',
        email: 'closed_loop_new@verluma.dev',
      }),
      userActor,
      session!.sessionId,
    )
    expect(updatedProfile.name).toBe('闭环用户已改名')
    expect(updatedProfile.email).toBe('closed_loop_new@verluma.dev')

    // 用同一个 Bearer 预热主体缓存，调岗保留会话，原部门授权失效，新部门须明确授权。
    await runWithLayer(
      assignUserRoles({
        id: created.id,
        departmentId: DEPT_RD_ID,
        addRoleIds: [SEED_IDS.roleDeptManager],
        removeRoleIds: [],
      }),
    )
    const readScope = Effect.gen(function* () {
      const current = yield* readSession
      expect(current?.sessionId).toBe(session!.sessionId)
      const principal = (yield* loadPrincipalFromDb(current!.userId))!
      expect(resolveDataScope(principal, 'user:read')).toEqual({ kind: 'NONE' })
      const plan = resolveDataScope(principal, 'resource:read')
      return plan.kind === 'DEPT_SET' ? plan.departmentIds.toSorted() : null
    })
    expect(await runWithLayer(readScope)).toEqual([
      DEPT_RD_ID,
      SEED_IDS.deptRdBackend,
      SEED_IDS.deptRdFrontend,
      SEED_IDS.deptRdQa,
    ])
    await runWithLayer(updateUser({ id: created.id, departmentId: DEPT_OPS_ID }))
    expect(await runWithLayer(readScope)).toBeNull()
    await runWithLayer(
      assignUserRoles({
        id: created.id,
        departmentId: DEPT_OPS_ID,
        addRoleIds: [SEED_IDS.roleDeptManager],
        removeRoleIds: [],
      }),
    )
    expect(await runWithLayer(readScope)).toEqual([
      DEPT_OPS_ID,
      SEED_IDS.deptOpsMarketing,
      SEED_IDS.deptOpsService,
    ])

    // 设为部门负责人后再软删，验证释放 username/email 并解除负责人关系。
    await pgDb.insert(departmentLeaders).values({ departmentId: DEPT_OPS_ID, userId: created.id })

    identitiesBeforeDelete.set(created.id, {
      email: updatedProfile.email,
      username: created.username,
    })
    await runWithLayer(removeUser(created.id))
    expect(await Effect.runPromise(readSession)).toBeNull()

    const [deletedUser] = await pgDb.select().from(users).where(eq(users.id, created.id))
    expect(deletedUser?.deletedAt).toBeTruthy()
    expect(deletedUser?.username).not.toBe('closed-loop-user')
    expect(deletedUser?.email).not.toBe('closed_loop_new@verluma.dev')

    const leaders = await pgDb
      .select()
      .from(departmentLeaders)
      .where(eq(departmentLeaders.userId, created.id))
    expect(leaders).toHaveLength(0)

    // 批量停用与批量删除
    const u1 = AdminUserSchema.parse(
      await runWithLayer(
        createUser({
          username: 'batch_u1',
          name: '批量用户1',
          email: 'batch_u1@verluma.dev',
          password: 'BatchPass#12345',
          mustChangePassword: true,
          departmentId: DEPT_RD_ID,
          roleIds: [],
          status: 'active',
        }),
      ),
    )
    const u2 = AdminUserSchema.parse(
      await runWithLayer(
        createUser({
          username: 'batch_u2',
          name: '批量用户2',
          email: 'batch_u2@verluma.dev',
          password: 'BatchPass#12345',
          mustChangePassword: true,
          departmentId: DEPT_RD_ID,
          roleIds: [],
          status: 'active',
        }),
      ),
    )

    const readBatchSessions = Effect.all([
      await signIn(u1.username, 'BatchPass#12345'),
      await signIn(u2.username, 'BatchPass#12345'),
    ])
    expect(await Effect.runPromise(readBatchSessions)).toMatchObject([
      { userId: u1.id },
      { userId: u2.id },
    ])
    const batchStatusRes = await runWithLayer(
      batchUpdateUserStatus({ ids: [u1.id, u2.id], status: 'disabled' }),
    )
    expect(batchStatusRes.updatedCount).toBe(2)
    expect(await Effect.runPromise(readBatchSessions)).toEqual([null, null])

    identitiesBeforeDelete.set(u1.id, u1)
    identitiesBeforeDelete.set(u2.id, u2)
    const batchRemoveRes = await runWithLayer(batchRemoveUsers({ ids: [u1.id, u2.id] }))
    expect(batchRemoveRes.deletedCount).toBe(2)
  })

  it('角色 CUSTOM 数据权限与成员管理：分配成员、自定义部门落库、移除成员', async () => {
    const pgDb = drizzle({ client: harness.pg })

    const customRole = await runWithLayer(
      createRole({
        code: 'custom_scope_role',
        name: '自定义范围角色',
        description: '测试 CUSTOM 多部门数据权限',
        dataScope: 'CUSTOM',
        customDepartmentIds: [DEPT_RD_ID, DEPT_OPS_ID],
        status: 'active',
        permissions: ['user:read'],
      }),
    )

    expect(customRole.dataScope).toBe('CUSTOM')
    const deptBindings = await pgDb
      .select()
      .from(roleDepartments)
      .where(eq(roleDepartments.roleId, customRole.id))
    expect(deptBindings.map((b) => b.departmentId)).toEqual(
      expect.arrayContaining([DEPT_RD_ID, DEPT_OPS_ID]),
    )

    await runWithLayer(
      assignRoleMembers({
        id: customRole.id,
        userIds: [MEMBER_USER_ID],
      }),
    )

    const members = await runWithLayer(
      listRoleMembers({
        id: customRole.id,
        page: 1,
        pageSize: 20,
        sortBy: undefined,
        sortOrder: 'desc',
      }),
    )
    expect(members.items.some((m) => m.id === MEMBER_USER_ID)).toBe(true)

    await runWithLayer(
      removeRoleMembers({
        id: customRole.id,
        userIds: [MEMBER_USER_ID],
      }),
    )

    const membersAfter = await runWithLayer(
      listRoleMembers({
        id: customRole.id,
        page: 1,
        pageSize: 20,
        sortBy: undefined,
        sortOrder: 'desc',
      }),
    )
    expect(membersAfter.items.some((m) => m.id === MEMBER_USER_ID)).toBe(false)
  })

  it('更新部门负责人后列表返回负责人 ID 和显示名称', async () => {
    await runWithLayer(
      updateDepartment({
        id: DEPT_RD_ID,
        name: '研发部',
        sortOrder: 10,
        status: 'active',
        leaderUserIds: [MEMBER_USER_ID],
      }),
    )

    const deptList = await runWithLayer(listDepartments({}))
    const rdDept = deptList.items.find((d) => d.id === DEPT_RD_ID)
    expect(rdDept?.leaders).toEqual([{ id: MEMBER_USER_ID, name: '研发成员' }])
    expect(DEPT_ROOT_ID).toBeTruthy()
  })

  it('登录日志与保留期清理：强退会话写入 session_revoked，cleanupExpiredLogs 仅清理过期记录', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const targetSessionId = randomUUID()
    const nowMs = await runWithLayer(Clock.currentTimeMillis)
    await runWithLayer(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        yield* sessionStore.seedSession({
          id: targetSessionId,
          userId: MEMBER_USER_ID,
          token: `tok-${targetSessionId}`,
          expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000),
        })
      }),
    )

    await runWithLayer(revokeUserSession({ id: MEMBER_USER_ID, sessionId: targetSessionId }))

    const loginLogsRes = await runWithLayer(
      listLoginLogs({
        eventType: 'session_revoked',
        page: 1,
        pageSize: 20,
        sortBy: undefined,
        sortOrder: 'desc',
      }),
    )
    expect(loginLogsRes.items.some((item) => item.userId === MEMBER_USER_ID)).toBe(true)

    // 插入过期（200天前，超过审计默认 180 天与登录默认 90 天保留期）与近期（1天前）的审计日志与登录日志
    const oldDate = Temporal.Instant.fromEpochMilliseconds(nowMs - 200 * 24 * 60 * 60 * 1000)
    const recentDate = Temporal.Instant.fromEpochMilliseconds(nowMs - 1 * 24 * 60 * 60 * 1000)

    const oldAuditId = randomUUID()
    const recentAuditId = randomUUID()
    await pgDb.insert(auditLogs).values([
      {
        id: oldAuditId,
        actorId: ADMIN_USER_ID,
        actorName: '系统超管',
        action: 'test:old',
        resourceType: 'test',
        resourceId: 'old-1',
        traceId: 'trace-old',
        createdAt: oldDate,
      },
      {
        id: recentAuditId,
        actorId: ADMIN_USER_ID,
        actorName: '系统超管',
        action: 'test:recent',
        resourceType: 'test',
        resourceId: 'recent-1',
        traceId: 'trace-recent',
        createdAt: recentDate,
      },
    ])

    const oldLoginId = randomUUID()
    const recentLoginId = randomUUID()
    await pgDb.insert(loginLogs).values([
      {
        id: oldLoginId,
        username: 'old_login_user',
        eventType: 'login_success',
        status: 'success',
        traceId: 'trace-login-old',
        createdAt: oldDate,
      },
      {
        id: recentLoginId,
        username: 'recent_login_user',
        eventType: 'login_success',
        status: 'success',
        traceId: 'trace-login-recent',
        createdAt: recentDate,
      },
    ])

    const cleanupRes = await runWithLayer(
      cleanupExpiredLogs().pipe(
        Effect.provideService(ModuleRegistry, createModuleRegistry([], [])),
      ),
    )
    expect(cleanupRes.auditDeletedCount).toBeGreaterThanOrEqual(1)
    expect(cleanupRes.loginDeletedCount).toBeGreaterThanOrEqual(1)

    const remainingOldAudit = await pgDb
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.id, oldAuditId))
    const remainingRecentAudit = await pgDb
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.id, recentAuditId))
    expect(remainingOldAudit).toHaveLength(0)
    expect(remainingRecentAudit).toHaveLength(1)

    const remainingOldLogin = await pgDb
      .select()
      .from(loginLogs)
      .where(eq(loginLogs.id, oldLoginId))
    const remainingRecentLogin = await pgDb
      .select()
      .from(loginLogs)
      .where(eq(loginLogs.id, recentLoginId))
    expect(remainingOldLogin).toHaveLength(0)
    expect(remainingRecentLogin).toHaveLength(1)
  })

  it('Excel (.xlsx) 导出与对称异步导入闭环：模板下载、部分成功/部分失败、错误报告下载', async () => {
    const pgDb = drizzle({ client: harness.pg })

    // 本用例自带软删账号，单独运行时也会检验导出的隐私边界。
    const [fixture] = await pgDb
      .insert(users)
      .values({
        name: '导出隐私测试',
        email: 'removed_export@verluma.dev',
        username: 'removed_export',
      })
      .returning({ id: users.id, email: users.email, username: users.username })
    identitiesBeforeDelete.set(fixture!.id, fixture!)
    await runWithLayer(removeUser(fixture!.id))

    // 1. 导出 .xlsx
    const exportJob = await runWithLayer(
      createExportJob({
        jobType: 'users',
        format: 'xlsx',
        filters: {},
      }),
    )
    const completedExport = await runWithLayer(
      executeExportJob({ exportJobId: exportJob.id, protocolVersion: 1 }, randomUUID()),
    )
    expect(completedExport.outcome).toBe('succeeded')
    expect(completedExport.resourceId).toBeTruthy()

    // 2. 下载导入模板
    const templateRes = await runWithLayer(
      downloadImportTemplate({
        jobType: 'users',
        format: 'xlsx',
      }),
    )
    expect(templateRes.filename).toContain('.xlsx')
    const templateBuf = Buffer.from(templateRes.contentBase64, 'base64')
    expect(templateBuf.subarray(0, 2).toString('utf8')).toBe('PK')

    expect(await parseReport(templateBuf)).toEqual({ headers: USER_IMPORT_HEADERS, rows: [] })
    const csvTemplate = await runWithLayer(
      downloadImportTemplate({ jobType: 'users', format: 'csv' }),
    )
    expect(await parseReport(Buffer.from(csvTemplate.contentBase64, 'base64'), 'csv')).toEqual({
      headers: USER_IMPORT_HEADERS,
      rows: [],
    })

    const csvContent = [
      USER_IMPORT_HEADERS.join(','),
      `xlsx_import_ok,"Excel
导入用户",,${IMPORT_PASSWORD},RD,,active`,
      '',
      `retry_import_user,+修正用户,invalid-email,${IMPORT_PASSWORD},RD,,active`,
    ].join('\n')

    const sourceObjectKey = await uploadImportSource(csvContent, adminActor)
    const source = {
      jobType: 'users' as const,
      originalFilename: 'users-import.csv',
      sourceObjectKey,
    }
    const preview = await preflight(source)
    expect(preview).toMatchObject({
      totalRows: 2,
      validatedRows: 1,
      issues: [{ rowNumber: 5, field: 'email' }],
    })
    expect(
      await pgDb.select().from(users).where(eq(users.username, 'xlsx_import_ok')),
    ).toHaveLength(0)
    expect(
      await pgDb.select().from(importJobs).where(eq(importJobs.sourceObjectKey, sourceObjectKey)),
    ).toMatchObject([{ id: preview.id, stage: 'confirmation', status: 'pending' }])
    const importJob = await runWithLayer(
      confirmImport({
        id: preview.id,
        validationId: preview.validationId!,
        confirmedRows: 1,
      }),
    )
    expect(importJob.validatedRows).toBe(1)

    const finishedImport = await completeImport(importJob.id)
    expect(finishedImport.outcome).toBe('partial_failed')
    expect(finishedImport.successRows).toBe(1)
    expect(finishedImport.failedRows).toBe(1)
    expect(finishedImport.errorResourceId).toBeTruthy()

    const [importedUser] = await pgDb
      .select()
      .from(users)
      .where(eq(users.username, 'xlsx_import_ok'))
    expect(importedUser).toBeTruthy()
    expect(importedUser?.email).toBeNull()
    expect(importedUser?.emailVerified).toBe(false)

    const [importedAccount] = await pgDb
      .select()
      .from(accounts)
      .where(and(eq(accounts.userId, importedUser!.id), eq(accounts.providerId, 'credential')))
    expect(
      await verifyPassword({ password: IMPORT_PASSWORD, hash: importedAccount!.password! }),
    ).toBe(true)

    // 3a. 含明文初始密码的源文件必须在导入完成后被删除，私有桶不得长期留存敏感凭据
    const sourceHeadAfterImport = await runWithLayer(
      Effect.gen(function* () {
        const storage = yield* StorageService
        return yield* storage.headObject(sourceObjectKey)
      }),
    )
    expect(sourceHeadAfterImport).toBeNull()

    const errorReportObjectKey = await findResourceObjectKey(finishedImport.errorResourceId!)
    const errorReport = await parseReport(await readStorageObject(errorReportObjectKey))
    expect(errorReport.headers).toEqual(USER_IMPORT_HEADERS)
    expect(errorReport.rows).toEqual([
      ['retry_import_user', '+修正用户', 'invalid-email', '', 'RD', '', 'active'],
    ])
    const errorReportDownload = await runWithLayer(presignImportErrorReportDownload(importJob.id))
    expect(errorReportDownload.downloadUrl).toBeTruthy()

    const fixed = [...errorReport.rows[0]!]
    fixed[2] = 'retry_import_user@example.com'
    fixed[3] = IMPORT_PASSWORD
    const corrected = await runWithLayer(
      Effect.gen(function* () {
        return yield* writeSpreadsheet({
          format: 'xlsx',
          policy: yield* transferPolicy('imports'),
          objectKey: 'imports/test/' + randomUUID(),
          sheets: [{ name: 'users', headers: errorReport.headers, rows: [fixed] }],
        })
      }),
    )
    const retryBytes = await readStorageObject(corrected.objectKey)
    const retryName = 'retry-users.xlsx'
    const retryKey = await uploadImportSource('', adminActor, {
      name: retryName,
      body: retryBytes,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    const retry = await confirmValidatedImport(retryKey, adminActor, retryName)
    expect(retry.preview).toMatchObject({ validatedRows: 1, issues: [] })
    expect(await completeImport(retry.job.id)).toMatchObject({
      outcome: 'succeeded',
      successRows: 1,
    })

    // 4. 导出 users .xlsx 必须逐项排除所有软删用户：删除前（原始）与删除后（脱敏）的邮箱、用户名均不得出现
    const deletedUsers = await pgDb
      .select({ id: users.id, email: users.email, username: users.username })
      .from(users)
      .where(sql`${users.deletedAt} IS NOT NULL`)
    expect(deletedUsers.length).toBeGreaterThanOrEqual(1)

    const exportObjectKey = await findResourceObjectKey(completedExport.resourceId!)
    const exportedUsers = await parseReport(await readStorageObject(exportObjectKey))
    const exportedCells = exportedUsers.rows.flat()

    for (const deleted of deletedUsers) {
      const before = identitiesBeforeDelete.get(deleted.id)
      expect(before, `已删账号 ${deleted.id} 必须有删除前快照`).toBeDefined()
      const identifiers = [before!.email, before!.username, deleted.email, deleted.username]
      for (const identifier of identifiers.filter((value) => value !== null)) {
        expect(exportedCells).not.toContain(identifier)
      }
    }

    expect(exportedCells).toContain('admin@verluma.dev')
  })

  it('私有导入错误报告资源隔离：同部门低权账号列表不可见，下载与删除均返回 DATA_SCOPE_DENIED', async () => {
    const { finished, jobId } = await runUserImport(rdImportManagerActor, [
      `admin,重复超管,dup_admin2@verluma.dev,${IMPORT_PASSWORD},RD,,active`,
      `report_owner_ok,报告归属测试,,${IMPORT_PASSWORD},RD,,active`,
    ])
    expect(finished.outcome).toBe('partial_failed')
    const importReader = {
      ...rdImportManagerActor,
      roles: rdImportManagerActor.roles.map((role) => ({
        ...role,
        permissions: ['import:read' as const],
      })),
    }
    const listedImports = await runWithLayer(
      listImportJobs({ page: 1, pageSize: 20, sortBy: 'createdAt', sortOrder: 'desc' }),
      importReader,
    )
    expect(listedImports.items.some((job) => job.id === jobId)).toBe(true)
    expect(await runWithLayer(presignImportErrorReportDownload(jobId), importReader)).toMatchObject(
      { jobId },
    )
    expect(finished.errorResourceId).toBeTruthy()
    const reportResourceId = finished.errorResourceId!

    const [reportResource] = await drizzle({ client: harness.pg })
      .select()
      .from(resources)
      .where(eq(resources.id, reportResourceId))
    expect(reportResource?.objectKey.startsWith('imports/reports/')).toBe(true)
    expect(reportResource?.ownerId).toBe(rdImportManagerId)
    expect(reportResource?.departmentId).toBe(DEPT_RD_ID)

    // 同部门普通成员（SELF_ONLY）与同部门主管（DEPT_AND_CHILDREN）均不得通过列表看到他人导入错误报告
    const memberActor: AuthenticatedUser = {
      id: MEMBER_USER_ID,
      email: 'member@verluma.dev',
      name: '研发成员',
      departmentId: DEPT_RD_ID,
      isSuperAdmin: false,
      isDisabled: false,
      roles: [
        {
          id: SEED_IDS.roleMember,
          dataScope: 'SELF_ONLY',
          customDepartmentIds: [],
          scopeOverrides: [],
          code: 'member',
          permissions: ['dict:read', 'param:read', 'resource:read'],
        },
      ],
    }
    const rdDeptManagerActor: AuthenticatedUser = {
      id: randomUUID(),
      email: 'rd_viewer@verluma.dev',
      name: '研发部门主管',
      departmentId: DEPT_RD_ID,
      isSuperAdmin: false,
      isDisabled: false,
      departmentIds: [DEPT_RD_ID],
      roles: [
        {
          id: SEED_IDS.roleDeptManager,
          departmentId: DEPT_RD_ID,
          subtreeDepartmentIds: [DEPT_RD_ID],
          dataScope: 'DEPT_AND_CHILDREN',
          customDepartmentIds: [],
          scopeOverrides: [],
          code: 'dept_manager',
          permissions: ['resource:read', 'resource:write'],
        },
      ],
    }

    const ownerWithoutImportRead = { ...rdImportManagerActor, roles: memberActor.roles }
    const ownerResults = await Promise.all(
      (['admin', 'client'] as const).map((surface) =>
        runWithLayer(
          Effect.flip(
            presignResourceDownload({ id: reportResourceId, disposition: 'attachment' }, surface),
          ),
          ownerWithoutImportRead,
        ),
      ),
    )
    expect(ownerResults.map((result) => result.code)).toEqual(['FORBIDDEN', 'FORBIDDEN'])

    const viewers = [memberActor, rdDeptManagerActor]
    const listResults = await Promise.all(
      viewers.map((actor) =>
        runWithLayer(
          listResources({ page: 1, pageSize: 100, sortBy: 'createdAt', sortOrder: 'desc' }),
          actor,
        ),
      ),
    )
    for (const listed of listResults) {
      expect(listed.items.some((item) => item.id === reportResourceId)).toBe(false)
    }

    const accessAttempts = viewers.flatMap((actor) => [
      runWithLayer(
        presignResourceDownload({ id: reportResourceId, disposition: 'attachment' }),
        actor,
      )
        .then(() => null)
        .catch((error: unknown) => error),
      runWithLayer(removeResource(reportResourceId), actor)
        .then(() => null)
        .catch((error: unknown) => error),
    ])
    const deniedErrors = await Promise.all(accessAttempts)
    for (const deniedError of deniedErrors) {
      expect(deniedError).toMatchObject({ code: 'DATA_SCOPE_DENIED', status: 403 })
    }
  })

  it('非超管导入越权 CUSTOM 角色：目标角色绑定越界部门时该行失败且不落库', async () => {
    const username = 'cross_dept_custom_import'
    const { finished, preview } = await runUserImport(rdImportManagerActor, [
      `${username},越权导入用户,${username}@verluma.dev,${IMPORT_PASSWORD},RD,${CROSS_DEPT_CUSTOM_ROLE_CODE},active`,
      `role_scope_ok,权限内用户,,${IMPORT_PASSWORD},RD,,active`,
    ])

    expect(finished.outcome).toBe('partial_failed')
    expect(finished.successRows).toBe(1)
    expect(finished.failedRows).toBe(1)
    expect(finished.errorResourceId).toBeTruthy()

    const pgDb = drizzle({ client: harness.pg })
    const imported = await pgDb.select().from(users).where(eq(users.username, username))
    expect(imported).toHaveLength(0)

    const reportObjectKey = await findResourceObjectKey(finished.errorResourceId!)
    const report = await parseReport(await readStorageObject(reportObjectKey))
    const failedRow = report.rows.find((row) => row[0] === username)
    expect(failedRow).toBeTruthy()
    expect(failedRow?.[3]).toBe('')
    expect(preview.issues[0]?.reason).toContain('禁止授予超出当前账号可见范围的自定义部门')
  })

  it('导入确认后目标角色新增越级的单项覆盖，执行时拒绝该行并保留其他合法行', async () => {
    const db = drizzle({ client: harness.pg })
    const roleId = randomUUID()
    await db.insert(roles).values({
      id: roleId,
      code: 'scope_import_change',
      name: '导入中变更',
      permissions: ['user:read'],
      dataScope: 'SELF_ONLY',
    })
    const key = await uploadImportSource(
      buildImportCsv([
        `scope_import_denied,导入撤权,,${IMPORT_PASSWORD},RD,scope_import_change,active`,
        `scope_import_ok,导入通过,,${IMPORT_PASSWORD},RD,,active`,
      ]),
      rdImportManagerActor,
    )
    const { job, preview } = await confirmValidatedImport(key, rdImportManagerActor)
    expect(preview.validatedRows).toBe(2)
    await db
      .update(roles)
      .set({
        scopeOverrides: [{ permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] }],
      })
      .where(eq(roles.id, roleId))
    const finished = await completeImport(job.id, rdImportManagerActor)
    expect(finished).toMatchObject({ outcome: 'partial_failed', successRows: 1, failedRows: 1 })
    expect(
      await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, 'scope_import_denied')),
    ).toEqual([])
    expect(
      await db.select({ id: users.id }).from(users).where(eq(users.username, 'scope_import_ok')),
    ).toHaveLength(1)
  })

  it('全局读取与限定导出取交集，受理后扩权不扩大文件，单项范围收窄后拒绝发布和下载', async () => {
    const db = drizzle({ client: harness.pg })
    const id = randomUUID()
    const roleId = randomUUID()
    await insertTestUsersAsync(db, [
      { id, name: '范围测试主管', username: 'scope_export_owner', departmentId: DEPT_RD_ID },
      {
        id: randomUUID(),
        name: '范围测试成员',
        username: 'scope_export_other',
        departmentId: DEPT_OPS_ID,
      },
      {
        id: randomUUID(),
        name: '范围测试同事',
        username: 'scope_export_peer',
        departmentId: DEPT_RD_ID,
      },
    ])
    await db.insert(roles).values({
      id: roleId,
      code: 'scope_export',
      name: '部分导出',
      permissions: ['user:read', 'export:create', 'export:read'],
      dataScope: 'ALL',
      scopeOverrides: [
        { permission: 'export:create', dataScope: 'CUSTOM', customDepartmentIds: [DEPT_RD_ID] },
      ],
    })
    await db.insert(userRoles).values({ userId: id, roleId })
    const actor = (await runWithLayer(loadPrincipalFromDb(id, true)))!
    expect(resolveDataScope(actor, 'user:read')).toEqual({ kind: 'ALL' })
    const create = () =>
      runWithLayer(
        createUsersListExportJob({
          format: 'csv',
          filters: { keyword: 'scope_export_' },
          columns: ['username'],
        }),
        actor,
      )
    const job = await create()
    const forged = await runWithLayer(
      Effect.flip(
        createExportJob({
          jobType: 'users',
          format: 'csv',
          filters: { keyword: 'scope_export_', _exportScope: 'ALL' },
        }),
      ),
      actor,
    )
    expect(forged.code).toBe('UNPROCESSABLE_ENTITY')
    const later = await runWithLayer(
      createExportJob({ jobType: 'users', format: 'csv', filters: { keyword: 'scope_export_' } }),
      actor,
    )
    expect(later.filters).toEqual({ keyword: 'scope_export_' })
    const [stored] = await db
      .select({ filters: exportJobs.filters })
      .from(exportJobs)
      .where(eq(exportJobs.id, later.id))
    expect(stored?.filters?._exportScope).toEqual({
      version: 2,
      plan: { kind: 'DEPT_SET', departmentIds: [DEPT_RD_ID], ownerId: id },
    })
    await db.update(roles).set({ scopeOverrides: [] }).where(eq(roles.id, roleId))
    const generate = (exportJobId: string) =>
      executeExportJob({ exportJobId, protocolVersion: 1 }, randomUUID())
    const result = await runWithLayer(generate(job.id))
    expect(result).toMatchObject({ outcome: 'succeeded', rowCount: 2 })
    const key = await findResourceObjectKey(result.resourceId!)
    const sheet = await parseReport(await readStorageObject(key), 'csv')
    expect(
      sheet.rows.map((row) => row[0] ?? '').sort((left, right) => left.localeCompare(right)),
    ).toEqual(['scope_export_owner', 'scope_export_peer'])
    expect((await runWithLayer(presignExportDownload(job.id), actor)).resourceId).toBe(
      result.resourceId,
    )
    await db
      .update(roles)
      .set({
        scopeOverrides: [
          { permission: 'export:create', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
        ],
      })
      .where(eq(roles.id, roleId))
    expect(await runWithLayer(Effect.flip(presignExportDownload(job.id)), actor)).toMatchObject({
      code: 'DATA_SCOPE_DENIED',
    })
    expect(await runWithLayer(Effect.flip(generate(later.id)))).toMatchObject({
      code: 'DATA_SCOPE_DENIED',
    })
  })

  it('用户列表导出组合筛选保留跨页结果及列顺序，CSV 和 XLSX 均排除邮箱', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const matching = Array.from({ length: 23 }, (_, index) => ({
      id: randomUUID(),
      username: `staff_export_${index}`,
      name: '导出筛选员工',
      email: `staff_export_${index}@verluma.dev`,
      status: 'active' as const,
      departmentId: DEPT_RD_ID,
    }))
    await insertTestUsersAsync(pgDb, [
      ...matching,
      {
        ...matching[0]!,
        id: randomUUID(),
        email: null,
        username: 'staff_export_other_dept',
        departmentId: DEPT_OPS_ID,
      },
      {
        ...matching[0]!,
        id: randomUUID(),
        email: null,
        username: 'staff_export_disabled',
        status: 'disabled',
      },
      {
        ...matching[0]!,
        id: randomUUID(),
        email: null,
        name: '其他人员',
        username: 'other_export_unmatched',
      },
    ])
    const filters = { keyword: '导出筛选', status: 'active' as const, departmentId: DEPT_RD_ID }
    const columns = ['status', 'username'] as const
    await Promise.all(
      (['csv', 'xlsx'] as const).map(async (format) => {
        const job = await runWithLayer(
          createUsersListExportJob({ format, filters, columns: [...columns] }),
          rdImportManagerActor,
        )
        expect(job).toMatchObject({ filters, columns, format })
        const jobResult = await runWithLayer(
          executeExportJob({ exportJobId: job.id, protocolVersion: 1 }, randomUUID()),
        )
        expect(jobResult).toMatchObject({ outcome: 'succeeded', rowCount: matching.length })
        const objectKey = await findResourceObjectKey(jobResult.resourceId!)
        const sheet = await parseReport(await readStorageObject(objectKey), format)
        expect(sheet.headers).toEqual(['状态', '用户名'])
        expect(
          sheet.rows.map((row) => row[1] ?? '').sort((left, right) => left.localeCompare(right)),
        ).toEqual(
          matching.map((user) => user.username).sort((left, right) => left.localeCompare(right)),
        )
        expect(sheet.rows.every((row) => row.length === 2 && row[0] === 'active')).toBe(true)
      }),
    )
    const denied = await runWithLayer(
      createUsersListExportJob({
        format: 'csv',
        filters: { ...filters, departmentId: DEPT_OPS_ID },
        columns: ['username'],
      }),
      rdImportManagerActor,
    )
    expect(
      await runWithLayer(
        executeExportJob({ exportJobId: denied.id, protocolVersion: 1 }, randomUUID()),
      ),
    ).toMatchObject({ rowCount: 0 })
    for (const invalid of [
      { ...filters, status: 'bad' },
      { ...filters, departmentId: 'bad' },
      { ...filters, roleId: randomUUID() },
      { ...filters, page: 1 },
    ]) {
      expect(
        CreateUsersExportInputSchema.safeParse({ format: 'csv', filters: invalid, columns })
          .success,
      ).toBe(false)
    }
  })

  it('登录日志半开区间 [startAt, endAt)：结束边界排除、起始边界包含', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const boundaryInstant = Temporal.Instant.fromEpochMilliseconds(
      await runWithLayer(Clock.currentTimeMillis),
    )
    const boundaryLoginId = randomUUID()
    await pgDb.insert(loginLogs).values({
      id: boundaryLoginId,
      username: 'boundary_login_user',
      eventType: 'login_success',
      status: 'success',
      traceId: 'trace-login-boundary',
      createdAt: boundaryInstant,
    })

    const baseQuery = {
      username: 'boundary_login_user',
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt' as const,
      sortOrder: 'desc' as const,
    }

    // endAt 严格小于：恰好在边界时刻的记录被排除
    const excluded = await runWithLayer(
      listLoginLogs({
        ...baseQuery,
        startAt: boundaryInstant.subtract({ seconds: 1 }).toString(),
        endAt: boundaryInstant.toString(),
      }),
    )
    expect(excluded.items.some((item) => item.id === boundaryLoginId)).toBe(false)

    // startAt 大于等于：恰好在边界时刻的记录被包含
    const included = await runWithLayer(
      listLoginLogs({
        ...baseQuery,
        startAt: boundaryInstant.toString(),
        endAt: boundaryInstant.add({ seconds: 1 }).toString(),
      }),
    )
    expect(included.items.some((item) => item.id === boundaryLoginId)).toBe(true)
  })
})
