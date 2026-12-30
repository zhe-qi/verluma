import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { createAppRouters } from '#router'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import {
  authLayerStub,
  hatchetLayerStub,
  redisLayerStub,
  storageLayerStub,
} from '#testing/stubs/index'
import { insertTestUsersAsync } from '#testing/user-membership'
import { isPermission } from '@verluma/authz/actions'
import {
  ALL_PERMISSIONS,
  AuthMeOutputSchema,
  CONTRACT_SCOPE_ENTRIES,
  CreateRoleInputSchema,
  NON_OPENAPI_CONTRACT_SCOPES,
  OPENAPI_CONTRACT_SCOPES,
  RoleSchema,
  getAccessMeta,
} from '@verluma/contract'
import {
  aiConversations,
  departments,
  roleDepartments,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { createHttpApp } from './http/app.ts'
import { AiService } from './infra/ai/ai.layer.ts'
import { AiEnvService, parseAiEnv } from './infra/ai/env.ts'
import { AuditService } from './infra/audit.layer.ts'
import { AuthService } from './infra/auth.layer.ts'
import { AuthzService } from './infra/authz.layer.ts'
import { parseEnv } from './infra/env.ts'
import { SseHubService } from './shared/sse-hub.ts'
import { createPgliteTestHarness, type PgliteTestHarness } from './testing/pglite-harness.ts'

interface ContractLeaf {
  readonly path: string
  readonly contract: {
    readonly '~orpc': {
      readonly outputSchema?: unknown
      readonly outputSchemas?: unknown[]
      readonly meta?: Record<string, unknown>
    }
  }
}

function collectContractLeaves(node: unknown, prefix: string[] = []): ContractLeaf[] {
  if (!node || typeof node !== 'object') {
    return []
  }
  if ('~orpc' in node) {
    return [{ path: prefix.join('.'), contract: node as ContractLeaf['contract'] }]
  }
  const results: ContractLeaf[] = []
  for (const [key, value] of Object.entries(node)) {
    results.push(...collectContractLeaves(value, [...prefix, key]))
  }
  return results
}

/** 按契约作用域条目收集全部叶子过程（路径以 `<scope>.` 为前缀） */
function collectScopeLeaves(entries: typeof CONTRACT_SCOPE_ENTRIES): ContractLeaf[] {
  return entries.flatMap((entry) => collectContractLeaves(entry.router, [entry.scope]))
}

/** 需要登录认证的契约作用域条目 */
const AUTHENTICATED_ENTRIES = CONTRACT_SCOPE_ENTRIES.filter(
  (entry) => entry.auth === 'authenticated',
)

/**
 * 显式允许声明 `permission: 'self'` 的路由白名单（仅限“只操作当前登录用户自身”的接口）。
 *
 * 铁律 4 用它与契约真实声明逐项比对形成防绕过闸门：任何未被列入白名单却声明 `self` 的路由，
 * 都可能是管理接口伪装成自助接口以绕过 403 拒绝集的越权后门，必须显式登记后才能放行。
 */
const SELF_PERMISSION_ROUTE_ALLOWLIST = [
  ...(isPermission('approval:read')
    ? [
        'admin.approvals.counts',
        'admin.approvals.listNotifications',
        'admin.approvals.readNotification',
      ]
    : []),
  'admin.auth.me',
  'admin.auth.presignAvatarUpload',
  'admin.auth.updateProfile',
  'admin.auth.changePassword',
  'admin.auth.verifyStepUp',
  'admin.auth.listSessions',
  'admin.auth.revokeSession',
  'admin.auth.revokeOtherSessions',
  'admin.dashboard.overview',
  // 版本、选择和回执只属于当前登录人，跨用户隔离由 dashboard/workbench.test.ts 验证。
  'admin.dashboard.workbench',
  'admin.dashboard.workbenchHistory',
  'admin.dashboard.workbenchPreview',
  'admin.dashboard.workbenchReceipt',
  'admin.dashboard.saveWorkbench',
  'admin.dashboard.selectWorkbench',
  'admin.notifications.unreadSummary',
  'admin.notifications.list',
  'admin.notifications.markRead',
  'admin.notifications.markAllRead',
  'admin.notifications.listNotices',
  // 与列表共用当前主体的可见范围。跨部门、草稿和停用账号由 notices-inbox.test.ts 验证。
  'admin.notifications.getNotice',
  'admin.notifications.markNoticeRead',
  // 仅本人和已指派审批人可查，决定另验版本、来源及业务权限。见 ai.plugin.test.ts。
  // 仅返回当前登录人的收件箱入口布尔值，发起和复核仍在领域层独立核权。
  'admin.proposals.capabilities',
  'admin.proposals.list',
  'admin.proposals.get',
  'admin.proposals.decide',
  'client.auth.me',
] as const

/**
 * 分批执行异步断言：每批固定并发、批间串行，避免无限并发压垮 PGlite 单连接或触发限流。
 */
async function runInBatches<T>(
  items: readonly T[],
  batchSize: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const batch = items.slice(0, batchSize)
  await Promise.all(batch.map((item) => task(item)))
  if (items.length > batchSize) {
    await runInBatches(items.slice(batchSize), batchSize, task)
  }
}

describe('4 条契约一致性铁律测试（Step 9 机械门禁）', () => {
  let harness: PgliteTestHarness

  const aiEnv = parseAiEnv({ NODE_ENV: 'development' })
  const env = parseEnv({
    NODE_ENV: 'development',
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

  it('铁律 1：全仓所有路由（各契约作用域）必须显式声明 output schema', () => {
    const allLeaves = collectScopeLeaves(CONTRACT_SCOPE_ENTRIES)
    expect(allLeaves.length).toBeGreaterThanOrEqual(40)

    for (const leaf of allLeaves) {
      const def = leaf.contract['~orpc']
      const hasOutput =
        def.outputSchema !== undefined ||
        (Array.isArray(def.outputSchemas) && def.outputSchemas.length > 0)
      expect(hasOutput, `路由 ${leaf.path} 缺少 output schema`).toBe(true)
    }
  })

  it('铁律 2：所有受保护路由必须声明 auth=authenticated 与合法权限点（ACTIONS 或 self）', () => {
    const protectedLeaves = collectScopeLeaves(AUTHENTICATED_ENTRIES)
    expect(protectedLeaves.length).toBeGreaterThanOrEqual(38)

    for (const leaf of protectedLeaves) {
      const access = getAccessMeta(leaf.contract as never)
      expect(access, `受保护路由 ${leaf.path} 缺少 accessMeta`).toBeDefined()
      expect(access?.auth, `受保护路由 ${leaf.path} 必须声明 auth=authenticated`).toBe(
        'authenticated',
      )
      const permission = access?.auth === 'authenticated' ? access.permission : ''
      const validPerm = permission === 'self' || isPermission(permission)
      expect(validPerm, `路由 ${leaf.path} 声明了未登记权限点：${permission}`).toBe(true)
    }
  })

  it('权限点 Schema 只接受已登记权限点，防止后续回归成 z.array(z.string())', () => {
    const validPermission = ALL_PERMISSIONS[0]
    if (!validPermission) {
      throw new Error('ALL_PERMISSIONS 不得为空')
    }
    const permissionArrays = [
      RoleSchema.shape.permissions,
      CreateRoleInputSchema.shape.permissions,
      AuthMeOutputSchema.shape.permissions,
    ] as const

    for (const schema of permissionArrays) {
      expect(schema.safeParse([validPermission]).success, '应接受 ALL_PERMISSIONS 合法成员').toBe(
        true,
      )
      expect(schema.safeParse(['not:a:real:permission']).success, '必须拒绝未登记权限字符串').toBe(
        false,
      )
    }
  })

  it('铁律 3：OpenAPI 3.1 规范快照（/spec.json）严禁包含任何 /admin 路由', async () => {
    const redisLayer = redisLayerStub()
    const appLayer = Layer.mergeAll(
      harness.dbLayer,
      AiService.layer(aiEnv),
      Layer.succeed(AiEnvService, aiEnv),
      AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
      redisLayer,
      AuthzService.layer.pipe(Layer.provide(redisLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      storageLayerStub(),
      hatchetLayerStub(),
      SseHubService.layer(),
    )
    const runtime = ManagedRuntime.make(appLayer)
    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const auth = await Effect.runPromise(Effect.provide(AuthService, authLayerStub()))
    const app = await createHttpApp({
      env,
      health,
      wideEventSink: WideEventSink.of({ emit: () => Effect.void }),
      auth,
      effectRuntime: runtime,
      routers: createAppRouters(),
    })

    try {
      const specRes = await app.inject({ method: 'GET', url: '/spec.json' })
      expect(specRes.statusCode).toBe(200)
      const spec = specRes.json() as { openapi: string; paths: Record<string, unknown> }
      expect(spec.openapi).toMatch(/^3\.1\./)

      const paths = Object.keys(spec.paths)
      expect(paths.length).toBeGreaterThan(0)

      const matchesScope = (path: string, scope: string) =>
        path === `/${scope}` || path.startsWith(`/${scope}/`)

      // 严禁包含任何未开启 OpenAPI 的作用域（当前为 admin）路径
      expect(
        paths.filter((p) => NON_OPENAPI_CONTRACT_SCOPES.some((scope) => matchesScope(p, scope))),
      ).toEqual([])
      // 必须包含全部开放作用域（client / public）路径
      for (const scope of OPENAPI_CONTRACT_SCOPES) {
        expect(
          paths.some((p) => matchesScope(p, scope)),
          `OpenAPI 快照必须包含 ${scope} 作用域路径`,
        ).toBe(true)
      }
    } finally {
      await app.close()
      await runtime.dispose()
    }
  })

  it('铁律 4：角色与数据权限夹具全量遍历受保护路由断言零越权泄漏（401 未登录 / 403 缺权 / 403 禁用 / 403 跨部门数据范围）', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const [otherDept] = await pgDb
      .insert(departments)
      .values({
        parentId: '0195b4e2-0000-7000-8000-000000000001',
        code: 'sales_isolated',
        name: '隔离销售部',
        ancestors: '/0195b4e2-0000-7000-8000-000000000001',
      })
      .returning()
    const [isolatedUser] = await insertTestUsersAsync(pgDb, {
      name: '销售隔离用户',
      email: 'sales.isolated@verluma.dev',
      username: 'sales.isolated',
      departmentId: otherDept!.id,
      status: 'active',
      isSuperAdmin: false,
    })
    const [disabledUser] = await pgDb
      .insert(users)
      .values({
        name: '已禁用账号',
        email: 'disabled.user@verluma.dev',
        username: 'disabled.user',
        status: 'disabled',
        isSuperAdmin: false,
      })
      .returning()
    // 数据范围限定本部门的受限主管：验证用户、个人会话和治理审计的隔离。
    const [scopedRole] = await pgDb
      .insert(roles)
      .values({
        code: 'rd_scoped_user_reader',
        name: '研发部受限用户查看',
        dataScope: 'DEPT_ONLY',
        permissions: ['user:read'],
        isSystem: false,
        status: 'active',
      })
      .returning()
    const [scopedManager] = await insertTestUsersAsync(pgDb, {
      name: '研发部受限主管',
      email: 'rd.scoped.manager@verluma.dev',
      username: 'rd.scoped.manager',
      departmentId: SEED_IDS.deptRd,
      status: 'active',
      isSuperAdmin: false,
    })
    // AI 入口与审计单独授权，范围只包含研发部，部门角色仅承载用户读权。
    const [scopedAi] = await pgDb
      .insert(roles)
      .values({
        code: 'rd_ai_reader',
        name: '研发部审计员',
        dataScope: 'CUSTOM',
        permissions: ['ai:use', 'ai:audit:read'],
      })
      .returning()
    await pgDb
      .insert(roleDepartments)
      .values({ roleId: scopedAi!.id, departmentId: SEED_IDS.deptRd })
    await pgDb.insert(userRoles).values([
      { userId: scopedManager!.id, roleId: scopedRole!.id, departmentId: SEED_IDS.deptRd },
      { userId: scopedManager!.id, roleId: scopedAi!.id },
    ])
    const [isolatedConversation] = await pgDb
      .insert(aiConversations)
      .values({
        userId: isolatedUser!.id,
        departmentId: otherDept!.id,
        title: '隔离部门会话',
        modelId: 'default',
        egressPolicyId: 'local-v1',
      })
      .returning({ id: aiConversations.id })

    const redisLayer = redisLayerStub()
    const appLayer = Layer.mergeAll(
      harness.dbLayer,
      AiService.layer(aiEnv),
      Layer.succeed(AiEnvService, aiEnv),
      AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
      redisLayer,
      AuthzService.layer.pipe(Layer.provide(redisLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      storageLayerStub(),
      hatchetLayerStub(),
      SseHubService.layer(),
    )
    const runtime = ManagedRuntime.make(appLayer)
    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const auth = await Effect.runPromise(
      Effect.provide(
        AuthService,
        authLayerStub({
          sessionsByCookie: {
            // 仅具备只读字典/参数/资源权限的研发成员
            'member-cookie': {
              sessionId: 'sess-member',
              userId: SEED_IDS.userMember,
              email: 'member@verluma.dev',
              name: '研发成员',
              expiresAt: '2027-01-01T00:00:00Z',
            },
            'disabled-cookie': {
              sessionId: 'sess-disabled',
              userId: disabledUser!.id,
              email: 'disabled.user@verluma.dev',
              name: '已禁用账号',
              expiresAt: '2027-01-01T00:00:00Z',
            },
            // 具备 user:read 但数据范围限制在本部门的受限主管
            'scoped-cookie': {
              sessionId: 'sess-scoped',
              userId: scopedManager!.id,
              email: 'rd.scoped.manager@verluma.dev',
              name: '研发部受限主管',
              expiresAt: '2027-01-01T00:00:00Z',
            },
          },
        }),
      ),
    )

    const app = await createHttpApp({
      env,
      health,
      wideEventSink: WideEventSink.of({ emit: () => Effect.void }),
      auth,
      effectRuntime: runtime,
      routers: createAppRouters(),
    })

    // 自动收集全部受保护作用域契约叶子，杜绝新增路由漏扫盲区
    const protectedLeaves = collectScopeLeaves(AUTHENTICATED_ENTRIES)
    expect(protectedLeaves.length).toBeGreaterThanOrEqual(38)

    // 契约叶子路径 'admin.users.getById' -> RPC 路径 'admin/users/getById'
    const toRpcPath = (leafPath: string): string => leafPath.replaceAll('.', '/')

    // 普通成员已授权权限点（与 seed.ts 中 member 角色保持一致）
    const memberGrantedPermissions = new Set<string>(['dict:read', 'param:read', 'resource:read'])

    // 先锁定 self 路由集合与显式白名单完全一致：管理接口一旦声明 self 以混入放行集合，会在此处直接失败
    const declaredSelfLeaves = protectedLeaves.filter((leaf) => {
      const access = getAccessMeta(leaf.contract as never)
      return access?.auth === 'authenticated' && access.permission === 'self'
    })
    expect(
      declaredSelfLeaves.map((leaf) => leaf.path).sort(),
      '声明 self 的路由必须与显式白名单完全一致，防止管理接口伪装自助接口绕过 403 拒绝集',
    ).toEqual([...SELF_PERMISSION_ROUTE_ALLOWLIST].sort())

    const memberDeniedLeaves = protectedLeaves.filter((leaf) => {
      const access = getAccessMeta(leaf.contract as never)
      if (!access || access.auth !== 'authenticated') {
        return false
      }
      // self 路由只允许来自上方显式白名单，其余一律按成员权限点进入 403 拒绝集
      return access.permission !== 'self' && !memberGrantedPermissions.has(access.permission)
    })
    expect(memberDeniedLeaves.length).toBeGreaterThan(0)

    const injectProtected = (
      rpcPath: string,
      options: { readonly cookie?: string; readonly input?: Record<string, unknown> } = {},
    ) =>
      app.inject({
        method: 'POST',
        url: `/api/rpc/${rpcPath}`,
        // 各批模拟不同来源，避免路由增长后共享限流预算导致断言收到 429。
        remoteAddress:
          options.cookie === 'disabled-cookie'
            ? '127.0.0.2'
            : options.cookie
              ? '127.0.0.3'
              : '127.0.0.1',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json',
          ...(options.cookie ? { cookie: `better-auth.session_token=${options.cookie}` } : {}),
        },
        payload: JSON.stringify({ json: options.input ?? {} }),
      })

    try {
      // 1. 匿名未登录全量遍历受保护路由 -> 全部必须 401（鉴权拦截器先于输入校验执行，空入参即可）
      await runInBatches(protectedLeaves, 8, async (leaf) => {
        const res = await injectProtected(toRpcPath(leaf.path))
        expect(res.statusCode, `匿名访问 ${leaf.path} 必须返回 401`).toBe(401)
      })

      // 2. 禁用账号全量遍历受保护路由 -> 全部必须 403
      await runInBatches(protectedLeaves, 8, async (leaf) => {
        const res = await injectProtected(toRpcPath(leaf.path), { cookie: 'disabled-cookie' })
        expect(res.statusCode, `禁用账号访问 ${leaf.path} 必须返回 403`).toBe(403)
      })

      // 3. 低权限普通成员全量遍历「未授权且非 self」叶子 -> 全部必须 403（零越权）
      await runInBatches(memberDeniedLeaves, 8, async (leaf) => {
        const res = await injectProtected(toRpcPath(leaf.path), { cookie: 'member-cookie' })
        expect(res.statusCode, `低权限成员访问 ${leaf.path} 必须返回 403`).toBe(403)
      })

      // 4. 跨部门数据范围隔离：持有 user:read 但仅限本部门的受限主管读取隔离部门用户 -> 403 零泄漏
      const crossDeptRes = await injectProtected('admin/users/getById', {
        cookie: 'scoped-cookie',
        input: { id: isolatedUser!.id },
      })
      expect(crossDeptRes.statusCode, '跨部门读取用户详情必须返回 403（零跨部门数据泄漏）').toBe(
        403,
      )
      const models = await injectProtected('admin/ai/listModels', { cookie: 'scoped-cookie' })
      expect(models.statusCode).toBe(200)
      expect(models.json()).toMatchObject({
        json: expect.arrayContaining([
          {
            id: aiEnv.AI_DEFAULT_MODEL,
            isDefault: true,
            label: expect.any(String),
            providerName: expect.any(String),
            contextWindowTokens: aiEnv.aiModels.find(({ id }) => id === aiEnv.AI_DEFAULT_MODEL)!
              .contextWindowTokens,
            supportsPredictions: true,
            supportsReasoning: expect.any(Boolean),
            supportsTools: expect.any(Boolean),
          },
        ]),
      })
      await runInBatches(
        ['admin/ai/getConversation', 'admin/ai/listAuditMessages'],
        2,
        async (path) => {
          const hidden = await injectProtected(path, {
            cookie: 'scoped-cookie',
            input: { id: isolatedConversation!.id },
          })
          expect(hidden.statusCode).toBe(404)
        },
      )
    } finally {
      await app.close()
      await runtime.dispose()
    }
  })
})
