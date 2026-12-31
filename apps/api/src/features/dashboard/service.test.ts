import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Duration, Effect, Layer } from 'effect'
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from 'vitest'

import { type DbService } from '#infra/db.layer'
import { type RedisService } from '#infra/redis.layer'
import { createModuleRegistry, ModuleRegistry, type ModuleManifest } from '#shared/module-manifest'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { insertTestUsersAsync } from '#testing/user-membership'
import {
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  DashboardOverviewOutputSchema,
} from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  auditLogs,
  departments,
  exportJobs,
  loginLogs,
  noticeReads,
  notices,
  roles,
  userRoles,
  users,
  webhookEvents,
} from '@verluma/db/schema'

import { moduleManifest as noticesModule } from '../notices/module.ts'
import { listMyVisibleNotices } from '../notifications/service.ts'
import { moduleManifest as opsModule } from '../ops/module.ts'
import { resolveDashboardWindow } from './logic.ts'
import { getActiveUserCountsRepo, getLoginClientDistributionRepo } from './repo.ts'
import { getDashboardAuditStats, getDashboardOpsStats, getDashboardOverview } from './service.ts'

const { noticeReach } = noticesModule.contributes.dashboardMetrics

// 导入、导出模块的分桶查询由各自模块验证，这里只验证聚合契约。
const exportMetrics = {
  id: 'exports',
  contributes: {
    dashboardMetrics: {
      asyncTasks: () =>
        Effect.succeed([
          { source: 'export', bucketIndex: -1, successCount: 1, failureCount: 1 },
          { source: 'export', bucketIndex: 0, successCount: 1, failureCount: 1 },
        ] as const),
    },
  },
} satisfies ModuleManifest
const importMetrics = {
  id: 'imports',
  contributes: {
    dashboardMetrics: {
      asyncTasks: () =>
        Effect.succeed([
          { source: 'import', bucketIndex: -1, successCount: 0, failureCount: 1 },
          { source: 'import', bucketIndex: 12, successCount: 1, failureCount: 1 },
        ] as const),
    },
  },
} satisfies ModuleManifest
const fullRegistry = createModuleRegistry(
  [noticesModule, opsModule, exportMetrics, importMetrics],
  ['dashboard', 'notices', 'ops', 'exports', 'imports'],
)
const emptyRegistry = createModuleRegistry([], ['dashboard'])

const NOW_MS = 1_750_000_000_000
const MS_PER_DAY = 86_400_000

function makeFixedClock(nowMs: number): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => nowMs,
    currentTimeMillis: Effect.sync(() => nowMs),
    monotonicTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
    sleep: (duration) =>
      Effect.promise(
        () => new Promise((resolve) => setTimeout(resolve, Duration.toMillis(duration))),
      ),
  }
}

const USER_A = '01950000-0000-7000-8000-000000000001'
const USER_B = '01950000-0000-7000-8000-000000000002'
const USER_C = '01950000-0000-7000-8000-000000000003'
const DEPT_A = '01950000-0000-7000-8000-000000000011'
const DEPT_B = '01950000-0000-7000-8000-000000000012'
const ROLE_B = '01950000-0000-7000-8000-000000000021'

const adminActor: AuthenticatedUser = {
  id: USER_A,
  email: 'admin@verluma.dev',
  name: '超管',
  departmentId: null,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}

const selfActor: AuthenticatedUser = {
  id: USER_B,
  email: 'member@verluma.dev',
  name: '成员B',
  departmentId: null,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: '01950000-0000-7000-8000-000000000022',
      code: 'reader',
      permissions: ['audit:read'],
      dataScope: 'SELF_ONLY',
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
}

function instantAt(epochMs: number): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(epochMs)
}

describe('dashboard.service SQL 下推聚合语义等价测试（PGlite）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  beforeEach(async () => {
    await harness.truncateAllTables()
  })

  const asActor = <A, E>(
    effect: Effect.Effect<A, E, DbService | CurrentActor | RedisService | ModuleRegistry>,
    actor: AuthenticatedUser = adminActor,
    registry: ModuleRegistry['Service'] = fullRegistry,
  ) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          redisLayerStub(),
          Layer.succeed(ModuleRegistry, registry),
          Layer.succeed(CurrentActor, actor),
          Layer.succeed(Clock.Clock, makeFixedClock(NOW_MS)),
        ),
      ),
    )

  const runOverview = (range: '7d' | '30d' | '90d', actor: AuthenticatedUser = adminActor) =>
    Effect.runPromise(asActor(getDashboardOverview({ range }), actor))

  it.effect('全站运维统计按周期复用快照，过期后按新时间重新统计', () =>
    asActor(
      Effect.gen(function* () {
        const read = (range: '7d' | '30d', atMs: number) =>
          getDashboardOpsStats({ range }).pipe(
            Effect.provideService(Clock.Clock, makeFixedClock(atMs)),
          )
        const first = yield* read('7d', NOW_MS)
        assert.deepEqual(yield* read('7d', NOW_MS + 5_000), first)
        const other = yield* read('30d', NOW_MS + 5_000)
        assert.equal(other.generatedAt, instantAt(NOW_MS + 5_000).toString())
        const fresh = yield* read('7d', NOW_MS + 16_000)
        assert.equal(fresh.generatedAt, instantAt(NOW_MS + 16_000).toString())
      }),
    ),
  )

  it('空库在 7d / 30d / 90d 周期下均返回完整零桶与 100% 安全兜底', async () => {
    const cases = [
      ['7d', 7],
      ['30d', 30],
      ['90d', 13],
    ] as const
    const outputs = await Promise.all(cases.map(([range]) => runOverview(range)))
    for (const [index, [, expectedLen]] of cases.entries()) {
      const output = outputs[index]!
      expect(() => DashboardOverviewOutputSchema.parse(output)).not.toThrow()
      expect(output.trend.points).toHaveLength(expectedLen)
      expect(output.trend.totalOperations).toBe(0)
      expect(output.trend.totalLogins).toBe(0)
      expect(output.trend.delta).toBe(0)
      expect(output.moduleActivity).toEqual({ total: 0, topShare: 0, items: [] })
      expect(output.clientDistribution.total).toBe(0)
      expect(output.kpis[1].numericValue).toBe(100)
    }
  })

  it('精确覆盖半开区间边界 [previousStart, currentStart) 与 [currentStart, end) 及末桶夹取', async () => {
    const pgDb = drizzle({ client: harness.pg })
    await pgDb.insert(users).values([
      { id: USER_A, name: '用户A', username: 'user-a', email: 'a@verluma.dev', status: 'active' },
      { id: USER_B, name: '用户B', username: 'user-b', email: 'b@verluma.dev', status: 'disabled' },
    ])

    const currentStart = NOW_MS - 7 * MS_PER_DAY
    const previousStart = NOW_MS - 14 * MS_PER_DAY

    // 审计日志：窗口外(-1ms / =endMs)、上期起点(=previousStart)、本期首桶(=currentStart)、本期末桶(=endMs-1ms)
    await pgDb.insert(auditLogs).values([
      {
        actorId: USER_A,
        actorName: '用户A',
        action: 'user:create',
        resourceType: 'user',
        traceId: randomUUID(),
        createdAt: instantAt(previousStart - 1),
      },
      {
        actorId: USER_A,
        actorName: '用户A',
        action: 'user:update',
        resourceType: 'user',
        traceId: randomUUID(),
        createdAt: instantAt(previousStart),
      },
      {
        actorId: USER_A,
        actorName: '用户A',
        action: 'role:update',
        resourceType: 'role',
        traceId: randomUUID(),
        createdAt: instantAt(currentStart),
      },
      {
        actorId: USER_B,
        actorName: '用户B',
        action: 'dict:update',
        resourceType: 'dict',
        traceId: randomUUID(),
        createdAt: instantAt(NOW_MS - 1),
      },
      {
        actorId: USER_A,
        actorName: '用户A',
        action: 'user:delete',
        resourceType: 'user',
        traceId: randomUUID(),
        createdAt: instantAt(NOW_MS),
      },
    ])

    const output = await Effect.runPromise(asActor(getDashboardAuditStats({ range: '7d' })))
    expect(output.trend.totalOperations).toBe(2)
    // 上期 1 条，本期 2 条 => +100%
    expect(output.trend.delta).toBe(100)
    expect(output.trend.points[0]?.operations).toBe(1)
    expect(output.trend.points[1]?.operations).toBe(0)
    expect(output.trend.points[6]?.operations).toBe(1)

    // SELF_ONLY 只看 USER_B 自己的 1 条本期记录
    const selfOutput = await runOverview('7d', selfActor)
    expect(selfOutput.trend.totalOperations).toBe(1)
    expect(selfOutput.trend.points[0]?.operations).toBe(0)
    expect(selfOutput.trend.points[6]?.operations).toBe(1)
  })

  it('成功登录用户去重、UA 终端优先级、登录成功率、Top-5 排序与异步任务统计完全等价', async () => {
    const pgDb = drizzle({ client: harness.pg })
    await pgDb.insert(users).values([
      { id: USER_A, name: '用户A', username: 'user-a', email: 'a@verluma.dev', status: 'active' },
      { id: USER_B, name: '用户B', username: 'user-b', email: 'b@verluma.dev', status: 'active' },
      { id: USER_C, name: '用户C', username: 'user-c', email: 'c@verluma.dev', status: 'disabled' },
    ])

    const currentStart = NOW_MS - 91 * MS_PER_DAY
    const previousStart = NOW_MS - 182 * MS_PER_DAY
    const bucket0Mid = currentStart + MS_PER_DAY
    const bucket12Mid = NOW_MS - MS_PER_DAY

    // 7 个不同模块，测试 Top-5 截断 + 同次数字典序稳定排序 + total 含全部操作
    const moduleEntries: Array<[string, number]> = [
      ['user', 6],
      ['role', 4],
      ['dict', 3],
      ['param', 2],
      ['notice', 1],
      ['import', 1],
      ['export', 1],
    ]
    await pgDb.insert(auditLogs).values(
      moduleEntries.flatMap(([resourceType, count]) =>
        Array.from({ length: count }, () => ({
          actorId: USER_A,
          actorName: '用户A',
          action: `${resourceType}:op`,
          resourceType,
          traceId: randomUUID(),
          createdAt: instantAt(bucket0Mid),
        })),
      ),
    )

    // 登录日志：包含上期、本期各 UA 优先级（open_api > mobile > desktop_web > other）、logout（非尝试）与 userId=null
    await pgDb.insert(loginLogs).values([
      {
        userId: USER_A,
        username: 'a',
        eventType: 'login_success',
        status: 'success',
        userAgent: 'curl/8.0',
        traceId: randomUUID(),
        createdAt: instantAt(previousStart + MS_PER_DAY),
      },
      {
        userId: USER_A,
        username: 'a',
        eventType: 'login_failed',
        status: 'failed',
        userAgent: 'curl/8.0',
        traceId: randomUUID(),
        createdAt: instantAt(previousStart + 2 * MS_PER_DAY),
      },
      {
        userId: USER_A,
        username: 'a',
        eventType: 'login_success',
        status: 'success',
        // 同时含 okhttp 与 Mozilla，必须按优先级命中 open_api
        userAgent: 'Mozilla/5.0 Android OkHttp/4.12.0',
        traceId: randomUUID(),
        createdAt: instantAt(bucket0Mid),
      },
      {
        userId: USER_A,
        username: 'a',
        eventType: 'logout',
        status: 'success',
        // 分类可复用，重复的 UA 仍须逐条计数。
        userAgent: 'Mozilla/5.0 Android OkHttp/4.12.0',
        traceId: randomUUID(),
        createdAt: instantAt(bucket0Mid + 1),
      },
      {
        userId: USER_B,
        username: 'b',
        eventType: 'login_success',
        status: 'success',
        // 同时含 iPhone 与 Mozilla，必须按优先级命中 mobile
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1',
        traceId: randomUUID(),
        createdAt: instantAt(bucket0Mid),
      },
      {
        userId: null,
        username: 'ghost',
        eventType: 'login_failed',
        status: 'failed',
        userAgent: 'Mozilla/5.0 Chrome/120',
        traceId: randomUUID(),
        createdAt: instantAt(bucket12Mid),
      },
      {
        userId: USER_A,
        username: 'a',
        eventType: 'logout',
        status: 'success',
        userAgent: null,
        traceId: randomUUID(),
        createdAt: instantAt(bucket12Mid),
      },
    ])

    {
      using query = vi.spyOn(harness.pg, 'query')
      const channels = await Effect.runPromise(
        asActor(
          getLoginClientDistributionRepo(
            { kind: 'SELF', ownerId: USER_A },
            resolveDashboardWindow(NOW_MS, '90d'),
          ),
        ),
      )
      assert.sameDeepMembers(channels, [
        { channel: 'open_api', count: 2 },
        { channel: 'other', count: 1 },
      ])
      assert.lengthOf(query.mock.calls, 1)
    }

    // 异步任务：覆盖 Webhook / 导出 / 导入的成功、失败与进行中（pending/received 不计入分母）
    await pgDb.insert(webhookEvents).values([
      {
        provider: 'demo',
        merchantAccount: 'm1',
        eventId: 'e-prev',
        payload: {},
        status: 'failed',
        receivedAt: instantAt(previousStart + MS_PER_DAY),
      },
      {
        provider: 'demo',
        merchantAccount: 'm1',
        eventId: 'e-ok',
        payload: {},
        status: 'processed',
        receivedAt: instantAt(bucket0Mid),
      },
      {
        provider: 'demo',
        merchantAccount: 'm1',
        eventId: 'e-pending',
        payload: {},
        status: 'received',
        receivedAt: instantAt(bucket0Mid),
      },
    ])
    // 公告与已读回执
    const [noticeRow] = await pgDb
      .insert(notices)
      .values({
        title: '测试公告',
        content: '内容',
        status: 'published',
        publishedAt: instantAt(bucket12Mid),
        publisherId: USER_A,
      })
      .returning({ id: notices.id })
    await pgDb.insert(noticeReads).values({ noticeId: noticeRow!.id, userId: USER_A })

    const [output, ops, overview] = await Promise.all([
      Effect.runPromise(asActor(getDashboardAuditStats({ range: '90d' }))),
      Effect.runPromise(asActor(getDashboardOpsStats({ range: '90d' }))),
      runOverview('90d'),
    ])
    expect(() => DashboardAuditStatsOutputSchema.parse(output)).not.toThrow()
    expect(() => DashboardOpsStatsOutputSchema.parse(ops)).not.toThrow()
    expect(overview.recentActivities).toContainEqual(
      expect.objectContaining({ id: `notice-${noticeRow!.id}`, title: '公告发布：测试公告' }),
    )

    // 模块排行：总数为全部 18 条，前 5 名同 1 次的按字典序取 export, import（排在 notice 之前）
    expect(output.moduleActivity.total).toBe(18)
    expect(output.moduleActivity.items.map((item) => item.resourceType)).toEqual([
      'user',
      'role',
      'dict',
      'param',
      'export',
    ])

    expect(output.clientDistribution.total).toBe(5)
    expect(
      Object.fromEntries(output.clientDistribution.items.map(({ key, count }) => [key, count])),
    ).toEqual({
      open_api: 2,
      mobile: 1,
      desktop_web: 1,
      other: 1,
    })
    expect(output.trend.totalLogins).toBe(5)

    // KPI 验证
    const kpiByKey = new Map(output.kpis.map((kpi) => [kpi.key, kpi]))
    // 本期活跃用户（来自 loginLogs 成功登录去重）：{USER_A, USER_B} = 2；上期：{USER_A} = 1 => +100%
    expect(kpiByKey.get('activeUsers')?.numericValue).toBe(2)
    expect(kpiByKey.get('activeUsers')?.hint).not.toContain('在线会话')
    expect(kpiByKey.get('activeUsers')?.delta).toBe(100)
    // 本期登录尝试 3 次（2 成功 1 失败，logout 不计入）=> 66.7%；上期 2 次（1 成功 1 失败）=> 50.0% => +16.7pt
    expect(kpiByKey.get('loginSuccessRate')?.numericValue).toBe(66.7)
    expect(kpiByKey.get('loginSuccessRate')?.delta).toBe(16.7)
    // 本期异步任务：webhook 1/0 + export 1/1 + import 1/1 => 3/5 = 60.0%；上期 1/4 = 25.0% => +35pt
    expect(ops.asyncHealthKpi).toMatchObject({
      key: 'asyncHealthRate',
      numericValue: 60,
      delta: 35,
    })
    expect(output.loginSecurity).toEqual({ current: 67, previous: 50 })

    // 雷达：账号启用 2/3 = 66.7 => 67；通知触达 1/2 = 50。
    const radarByKey = new Map(ops.healthRadar.map((item) => [item.key, item]))
    expect(radarByKey.get('account_activation')?.current).toBe(67)
    expect(radarByKey.get('notice_reach')?.current).toBe(50)
    expect(radarByKey.get('webhook_reliability')).toMatchObject({ current: 100, baseline: 0 })
    expect(radarByKey.get('export_stability')).toMatchObject({ current: 50, baseline: 50 })
    expect(radarByKey.get('import_pass_rate')).toMatchObject({ current: 50, baseline: 0 })
  })

  it.effect('定向公告按当前受众去重，忽略受众以外的回执', () =>
    Effect.gen(function* () {
      const db = drizzle({ client: harness.pg })
      const departmentNotice = randomUUID()
      const roleNotice = randomUUID()
      const secondRole = randomUUID()
      const disabledRole = randomUUID()
      const deletedRole = randomUUID()
      const deletedUser = randomUUID()
      yield* Effect.promise(async () => {
        await db.insert(departments).values({ id: DEPT_A, code: 'a', name: '部门 A' })
        await insertTestUsersAsync(db, [
          {
            id: USER_A,
            name: '成员 A',
            username: 'user-a',
            email: 'a@example.test',
            departmentId: DEPT_A,
          },
          {
            id: USER_B,
            name: '成员 B',
            email: 'b@example.test',
            username: 'user-b',
            departmentId: DEPT_A,
            status: 'disabled',
          },
          { id: USER_C, name: '成员 C', username: 'user-c', email: 'c@example.test' },
          {
            id: deletedUser,
            name: '已删除',
            email: 'deleted@example.test',
            username: 'deleted',
            departmentId: DEPT_A,
            deletedAt: instantToDate(instantAt(NOW_MS)),
          },
        ])
        await db.insert(roles).values([
          { id: ROLE_B, code: 'one', name: '角色一' },
          { id: secondRole, code: 'two', name: '角色二' },
          { id: disabledRole, code: 'disabled', name: '停用角色', status: 'disabled' },
          { id: deletedRole, code: 'deleted', name: '已删除角色', deletedAt: instantAt(NOW_MS) },
        ])
        await db.insert(userRoles).values([
          { userId: USER_A, roleId: ROLE_B },
          { userId: USER_A, roleId: secondRole },
          { userId: USER_C, roleId: disabledRole },
          { userId: USER_C, roleId: deletedRole },
        ])
        const base = {
          content: '内容',
          status: 'published',
          publishedAt: instantAt(NOW_MS),
        } as const
        await db.insert(notices).values([
          {
            ...base,
            id: departmentNotice,
            title: '部门公告',
            targetScope: 'departments',
            targetDepartmentIds: [DEPT_A, DEPT_A],
          },
          {
            ...base,
            id: roleNotice,
            title: '角色公告',
            targetScope: 'roles',
            targetRoleIds: [ROLE_B, secondRole, disabledRole, deletedRole],
          },
          { ...base, title: '已删除公告', deletedAt: instantAt(NOW_MS) },
          { ...base, title: '草稿', status: 'draft', publishedAt: null },
        ])
        await db.insert(noticeReads).values([
          { noticeId: departmentNotice, userId: USER_A },
          { noticeId: roleNotice, userId: USER_A },
          { noticeId: departmentNotice, userId: deletedUser },
          { noticeId: roleNotice, userId: USER_C },
        ])
      })
      using query = vi.spyOn(harness.pg, 'query')
      assert.deepEqual(yield* asActor(noticeReach()), {
        publishedCount: 2,
        expectedReads: 2,
        actualReads: 2,
      })
      assert.lengthOf(query.mock.calls, 1)
      yield* Effect.promise(() =>
        db.insert(noticeReads).values({ noticeId: departmentNotice, userId: USER_B }),
      )
      assert.deepEqual(yield* asActor(noticeReach()), {
        publishedCount: 2,
        expectedReads: 2,
        actualReads: 2,
      })
      const ops = yield* asActor(getDashboardOpsStats({ range: '7d' }))
      assert.equal(ops.healthRadar.find((item) => item.key === 'notice_reach')?.current, 100)
    }),
  )

  it.effect('看板与收件箱对全员、部门、角色公告使用同一受众范围', () =>
    Effect.gen(function* () {
      const pgDb = drizzle({ client: harness.pg })
      const allId = randomUUID()
      const deptId = randomUUID()
      const roleId = randomUUID()
      const base = {
        content: '公告内容',
        status: 'published',
        publishedAt: instantAt(NOW_MS - 1),
      } as const
      yield* Effect.promise(async () => {
        await pgDb.insert(users).values([
          { id: USER_A, name: '用户 A', username: 'user-a' },
          { id: USER_B, name: '用户 B', username: 'user-b' },
          { id: USER_C, name: '用户 C', username: 'user-c' },
        ])
        await pgDb.insert(notices).values([
          { ...base, id: allId, title: '全员公告', targetScope: 'all' },
          {
            ...base,
            id: deptId,
            title: '部门 A 公告',
            targetScope: 'departments',
            targetDepartmentIds: [DEPT_A],
          },
          {
            ...base,
            id: roleId,
            title: '角色 B 公告',
            targetScope: 'roles',
            targetRoleIds: [ROLE_B],
          },
          { ...base, title: '草稿公告', status: 'draft', publishedAt: null },
          { ...base, title: '已删除公告', deletedAt: instantAt(NOW_MS - 1) },
        ])
      })

      const cases = [
        {
          actor: { ...adminActor, departmentId: DEPT_B, departmentIds: [DEPT_A, DEPT_B] },
          expected: [allId, deptId],
        },
        {
          actor: {
            ...selfActor,
            roles: [{ ...selfActor.roles[0]!, id: ROLE_B, code: 'role_b', permissions: [] }],
          },
          expected: [allId, roleId],
        },
        {
          actor: { ...selfActor, id: USER_C, departmentId: DEPT_B, departmentIds: [DEPT_B] },
          expected: [allId],
        },
      ] satisfies Array<{ actor: AuthenticatedUser; expected: string[] }>

      for (const { actor, expected } of cases) {
        const overview = yield* asActor(getDashboardOverview({ range: '7d' }), actor)
        const inbox = yield* asActor(
          listMyVisibleNotices({ page: 1, pageSize: 20, sortBy: 'publishedAt', sortOrder: 'desc' }),
          actor,
        )
        const overviewNotices = overview.recentActivities.filter((item) => item.kind === 'notice')
        assert.deepStrictEqual(
          new Set(overviewNotices.map((item) => item.id.slice('notice-'.length))),
          new Set(inbox.items.map((item) => item.id)),
        )
        assert.deepStrictEqual(new Set(inbox.items.map((item) => item.id)), new Set(expected))
        if (actor.id === USER_C) {
          assert.deepStrictEqual(
            overviewNotices.map((item) => item.title),
            ['公告发布：全员公告'],
          )
        }
      }
    }),
  )

  it.effect('空模块注册表只查询核心表，返回空公告和零异步任务指标', () =>
    Effect.gen(function* () {
      const db = drizzle({ client: harness.pg })
      // 隐藏可选表，确保缺模块时连试探性查询也不会发生。
      yield* Effect.promise(() =>
        harness.pg.exec(`
          alter table notices rename to unavailable_notices;
          alter table notice_reads rename to unavailable_notice_reads;
          alter table webhook_events rename to unavailable_webhook_events;
          alter table export_jobs rename to unavailable_export_jobs;
          alter table import_jobs rename to unavailable_import_jobs;
        `),
      )
      yield* Effect.gen(function* () {
        yield* Effect.promise(() =>
          db.insert(users).values({ id: USER_A, name: '账号 A', username: 'user-a' }),
        )
        const overview = yield* asActor(
          getDashboardOverview({ range: '7d' }),
          adminActor,
          emptyRegistry,
        )
        const ops = yield* asActor(getDashboardOpsStats({ range: '7d' }), adminActor, emptyRegistry)
        assert.isEmpty(overview.recentActivities)
        assert.equal(ops.asyncHealthKpi.numericValue, 0)
        assert.equal(ops.healthRadar.find((item) => item.key === 'notice_reach')?.current, 0)
        assert.equal(
          ops.healthRadar.find((item) => item.key === 'account_activation')?.current,
          100,
        )
      }).pipe(
        Effect.ensuring(
          Effect.promise(() =>
            harness.pg.exec(`
              alter table unavailable_notices rename to notices;
              alter table unavailable_notice_reads rename to notice_reads;
              alter table unavailable_webhook_events rename to webhook_events;
              alter table unavailable_export_jobs rename to export_jobs;
              alter table unavailable_import_jobs rename to import_jobs;
            `),
          ),
        ),
      )
    }),
  )

  it.effect('拥有 ALL 数据范围的个人入口忽略他人的审计、登录、会话和任务', () =>
    Effect.gen(function* () {
      const pgDb = drizzle({ client: harness.pg })
      const createdAt = instantAt(NOW_MS - MS_PER_DAY)
      const audit = { action: 'user:update', resourceType: 'user', createdAt }
      const login = { eventType: 'login_failed', status: 'failed', createdAt } as const
      yield* Effect.promise(async () => {
        await pgDb.insert(users).values([
          { id: USER_A, name: '用户A', username: 'user-a', email: 'a@verluma.dev' },
          { id: USER_B, name: '用户B', username: 'user-b', email: 'b@verluma.dev' },
        ])
        await pgDb.insert(auditLogs).values({
          ...audit,
          actorId: USER_A,
          actorName: '用户A',
          traceId: randomUUID(),
        })
        await pgDb.insert(loginLogs).values({
          ...login,
          userId: USER_A,
          username: '用户A',
          traceId: randomUUID(),
        })
      })

      const actor = { ...adminActor, isSuperAdmin: false }
      const overview = asActor(getDashboardOverview({ range: '7d' }), actor)
      const before = yield* overview
      assert.deepStrictEqual(
        before.kpis.map((kpi) => kpi.key),
        ['operations', 'loginSuccessRate'],
      )
      assert.strictEqual(before.trend.totalOperations, 1)
      assert.strictEqual(before.trend.totalLogins, 1)
      assert.deepStrictEqual(before.recentActivities.map((item) => item.kind).sort(), [
        'audit',
        'security_login',
      ])

      yield* Effect.promise(async () => {
        await pgDb.insert(auditLogs).values({
          ...audit,
          actorId: USER_B,
          actorName: '用户B',
          traceId: randomUUID(),
        })
        await pgDb.insert(loginLogs).values({
          ...login,
          userId: USER_B,
          username: '用户B',
          traceId: randomUUID(),
        })
        await pgDb.insert(exportJobs).values({
          ownerId: USER_B,
          jobType: 'users',
          status: 'failed',
          createdAt,
        })
      })
      assert.deepStrictEqual(yield* overview, before)
    }),
  )

  it.effect('部门主管能统计同部门成员，其他部门成功登录不改变活跃人数与逐桶走势', () =>
    Effect.gen(function* () {
      const pgDb = drizzle({ client: harness.pg })
      const range = '7d'
      const currentMs = NOW_MS - 2 * MS_PER_DAY
      const previousMs = NOW_MS - 8 * MS_PER_DAY
      const actor: AuthenticatedUser = {
        ...adminActor,
        isSuperAdmin: false,
        departmentId: DEPT_A,
        departmentIds: [DEPT_A],
        roles: [{ ...selfActor.roles[0]!, departmentId: DEPT_A, dataScope: 'DEPT_ONLY' }],
      }
      yield* Effect.promise(async () => {
        await pgDb.insert(departments).values([
          { id: DEPT_A, name: '部门A', code: 'a' },
          { id: DEPT_B, name: '部门B', code: 'b' },
        ])
        await insertTestUsersAsync(pgDb, [
          {
            id: USER_A,
            departmentId: DEPT_A,
            name: '主管A',
            username: 'user-a',
            email: 'a@verluma.dev',
          },
          {
            id: USER_B,
            departmentId: DEPT_A,
            name: '成员A',
            username: 'user-b',
            email: 'b@verluma.dev',
          },
          {
            id: USER_C,
            departmentId: DEPT_B,
            name: '成员B',
            username: 'user-c',
            email: 'c@verluma.dev',
          },
        ])
        await pgDb.insert(auditLogs).values({
          actorId: USER_B,
          actorName: '成员A',
          departmentId: DEPT_A,
          action: 'user:update',
          resourceType: 'user',
          traceId: randomUUID(),
          createdAt: instantAt(currentMs),
        })
        await pgDb.insert(loginLogs).values([
          {
            userId: USER_B,
            departmentId: DEPT_A,
            username: '成员A',
            eventType: 'login_failed',
            status: 'failed',
            traceId: randomUUID(),
            createdAt: instantAt(previousMs),
          },
          {
            userId: USER_B,
            departmentId: DEPT_A,
            username: '成员A',
            eventType: 'login_success',
            status: 'success',
            traceId: randomUUID(),
            createdAt: instantAt(currentMs),
          },
          {
            userId: USER_A,
            departmentId: DEPT_A,
            username: '主管A',
            eventType: 'login_success',
            status: 'success',
            traceId: randomUUID(),
            createdAt: instantAt(currentMs),
          },
        ])
      })

      const stats = asActor(getDashboardAuditStats({ range }), actor)
      const totals = asActor(
        getActiveUserCountsRepo(
          { kind: 'DEPT', ownerId: actor.id, departmentId: DEPT_A },
          resolveDashboardWindow(NOW_MS, range),
        ),
        actor,
      )
      const before = yield* stats
      const beforeTotals = yield* totals
      // 上期只有一次失败登录；本期 主管A + 成员A 成功登录去重为 2 人。
      assert.deepStrictEqual(beforeTotals, { currentActiveUsers: 2, previousActiveUsers: 0 })
      assert.strictEqual(before.kpis[0].numericValue, 2)
      assert.strictEqual(before.kpis[0].delta, 100)
      assert.include(before.kpis[0].spark, 2)
      assert.strictEqual(Math.max(...before.kpis[0].spark), 2)
      assert.strictEqual(before.trend.totalOperations, 1)
      assert.strictEqual(before.trend.totalLogins, 2)
      assert.deepStrictEqual(before.loginSecurity, { current: 100, previous: 0 })
      assert.strictEqual(before.clientDistribution.total, 2)
      assert.deepStrictEqual(
        before.moduleActivity.items.map(({ resourceType, count }) => ({ resourceType, count })),
        [{ resourceType: 'user', count: 1 }],
      )
      assert.deepStrictEqual(
        before.recentActivities.map((item) => item.kind),
        ['audit', 'security_login'],
      )

      yield* Effect.promise(() =>
        pgDb.insert(loginLogs).values([
          {
            userId: USER_C,
            departmentId: DEPT_B,
            username: '成员B',
            eventType: 'login_success',
            status: 'success',
            traceId: randomUUID(),
            createdAt: instantAt(previousMs),
          },
          {
            userId: USER_C,
            departmentId: DEPT_B,
            username: '成员B',
            eventType: 'login_success',
            status: 'success',
            traceId: randomUUID(),
            createdAt: instantAt(currentMs),
          },
        ]),
      )
      assert.deepStrictEqual(yield* totals, beforeTotals)
      assert.deepStrictEqual(yield* stats, before)

      yield* Effect.promise(() =>
        pgDb.insert(loginLogs).values({
          userId: USER_C,
          departmentId: DEPT_B,
          username: '成员B',
          eventType: 'login_failed',
          status: 'failed',
          traceId: randomUUID(),
          createdAt: instantAt(currentMs),
        }),
      )
      assert.deepStrictEqual(yield* totals, beforeTotals)
      assert.deepStrictEqual(yield* stats, before)
    }),
  )
})
