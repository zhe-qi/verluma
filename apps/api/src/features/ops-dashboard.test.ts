import { randomUUID } from 'node:crypto'

import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Effect, Exit, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { type DbService } from '#infra/db.layer'
import { type HatchetService } from '#infra/hatchet.layer'
import { RedisService } from '#infra/redis.layer'
import { WEBHOOK_PROCESS_TASK, WebhookService, type StoredWebhookEvent } from '#infra/webhook.layer'
import { ModuleRegistry } from '#shared/module-manifest'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub, redisLayerStub } from '#testing/stubs/index'
import {
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  DashboardOverviewOutputSchema,
  ListOpsCacheKeysOutputSchema,
  OpsCacheOverviewOutputSchema,
  OpsRuntimeStatusOutputSchema,
  WebhookEventDetailSchema,
} from '@verluma/contract'
import {
  auditLogs,
  exportJobs,
  importJobs,
  loginLogs,
  noticeReads,
  notices,
  userNotifications,
  users,
  webhookEvents,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'
import { HealthRegistry } from '@verluma/runtime'

import { moduleRegistry } from '../composition/modules.gen.ts'
import {
  getDashboardAuditStats,
  getDashboardOpsStats,
  getDashboardOverview,
} from './dashboard/service.ts'
import {
  getCacheOverview,
  getRuntimeStatus,
  getWebhookEventById,
  invalidateAuthzCache,
  listCacheKeys,
  listWebhookEvents,
  purgeCacheByPrefix,
  reconcileWebhooks,
  replayWebhookEvent,
} from './ops/service.ts'

const adminActor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '系统超管',
  departmentId: SEED_IDS.deptHq,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}

const selfOnlyMemberActor: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  email: 'member@verluma.dev',
  name: '普通成员',
  departmentId: SEED_IDS.deptRd,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: SEED_IDS.roleMember,
      code: 'member',
      permissions: ['audit:read'],
      dataScope: 'SELF_ONLY',
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
}

function makeRequestContextLayer(actor: AuthenticatedUser) {
  return Layer.mergeAll(
    Layer.succeed(CurrentActor, actor),
    Layer.succeed(CurrentRequestContext, {
      traceId: `trace-${randomUUID().slice(0, 8)}`,
      ipAddress: '127.0.0.1',
      userAgent: 'VerlumaTest/1.0',
      authMode: 'cookie',
      sessionId: `sess-${randomUUID().slice(0, 8)}`,
      user: actor,
    }),
  )
}

describe('演示种子幂等性 + Dashboard 聚合 + Ops 运维工作台闭环（PGlite）', () => {
  let harness: PgliteTestHarness
  const hatchetStub = createHatchetStub()
  const processedWebhookEvents: StoredWebhookEvent[] = []

  const healthLayer = HealthRegistry.layer
  const redisLayer = redisLayerStub()
  const hatchetLayer = hatchetStub.layer
  const sseHubLayer = SseHubService.layer({ subscribeBroadcast: false }).pipe(
    Layer.provide(redisLayer),
  )

  type OpsDashboardServices =
    | DbService
    | AuditService
    | HatchetService
    | RedisService
    | WebhookService
    | HealthRegistry
    | ModuleRegistry
    | SseHubService

  let runtime: ManagedRuntime.ManagedRuntime<OpsDashboardServices, unknown>

  const runAs = <A, E>(
    effect: Effect.Effect<A, E, OpsDashboardServices | CurrentActor>,
    actor: AuthenticatedUser = adminActor,
  ) => runtime.runPromise(effect.pipe(Effect.provide(makeRequestContextLayer(actor))))

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    const pgDb = drizzle({ client: harness.pg })
    await seedDatabase(pgDb, { includeDemoData: true })

    const auditLayer = AuditService.layerLive.pipe(Layer.provide(harness.dbLayer))
    const webhookLayer = WebhookService.layer({
      onProcess: (event) =>
        Effect.sync(() => {
          processedWebhookEvents.push(event)
        }),
    }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, hatchetLayer)))

    const runtimeLayer = Layer.mergeAll(
      harness.dbLayer,
      auditLayer,
      redisLayer,
      hatchetLayer,
      webhookLayer,
      healthLayer,
      Layer.succeed(ModuleRegistry, moduleRegistry),
      sseHubLayer,
    )
    runtime = ManagedRuntime.make(runtimeLayer)

    // 注册模拟健康探针与一条 SSE 订阅，供 runtimeStatus 断言真实探针与连接统计
    await runtime.runPromise(
      Effect.gen(function* () {
        const health = yield* HealthRegistry
        yield* health.register({ name: 'postgres', check: Effect.void })
        const hub = yield* SseHubService
        hub.subscribe(SEED_IDS.userSuperAdmin, () => {})
      }),
    )
  })

  afterAll(async () => {
    await runtime.dispose()
    await harness.close()
  })

  it('seedDatabase({ includeDemoData: true }) 重复执行严格幂等且生成丰满演示轨迹', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const countRows = async () => {
      const [
        userCount,
        auditCount,
        loginCount,
        webhookCount,
        exportCount,
        importCount,
        noticeCount,
        readCount,
        notifCount,
      ] = await Promise.all([
        pgDb.select({ n: sql<number>`count(*)::int` }).from(users),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(auditLogs),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(loginLogs),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(webhookEvents),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(exportJobs),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(importJobs),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(notices),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(noticeReads),
        pgDb.select({ n: sql<number>`count(*)::int` }).from(userNotifications),
      ])
      return {
        users: Number(userCount[0]?.n ?? 0),
        auditLogs: Number(auditCount[0]?.n ?? 0),
        loginLogs: Number(loginCount[0]?.n ?? 0),
        webhookEvents: Number(webhookCount[0]?.n ?? 0),
        exportJobs: Number(exportCount[0]?.n ?? 0),
        importJobs: Number(importCount[0]?.n ?? 0),
        notices: Number(noticeCount[0]?.n ?? 0),
        noticeReads: Number(readCount[0]?.n ?? 0),
        userNotifications: Number(notifCount[0]?.n ?? 0),
      }
    }

    const before = await countRows()
    expect(before.users).toBeGreaterThanOrEqual(8)
    expect(before.auditLogs).toBeGreaterThanOrEqual(180)
    expect(before.loginLogs).toBeGreaterThanOrEqual(140)
    expect(before.webhookEvents).toBeGreaterThanOrEqual(24)
    expect(before.exportJobs).toBeGreaterThanOrEqual(8)
    expect(before.importJobs).toBeGreaterThanOrEqual(8)
    expect(before.notices).toBeGreaterThanOrEqual(4)
    expect(before.noticeReads).toBeGreaterThan(0)
    expect(before.userNotifications).toBeGreaterThanOrEqual(6)

    // 二次执行必须零重复插入
    await seedDatabase(pgDb, { includeDemoData: true })
    const after = await countRows()
    expect(after).toEqual(before)
  })

  it('看板的审计统计在 7d / 30d / 90d 周期下返回真实数据并受行级数据范围隔离', async () => {
    const [d7, d30, d90, member30, overview, ops] = await Promise.all([
      runAs(getDashboardAuditStats({ range: '7d' })),
      runAs(getDashboardAuditStats({ range: '30d' })),
      runAs(getDashboardAuditStats({ range: '90d' })),
      runAs(getDashboardAuditStats({ range: '30d' }), selfOnlyMemberActor),
      runAs(getDashboardOverview({ range: '30d' }), selfOnlyMemberActor),
      runAs(getDashboardOpsStats({ range: '30d' })),
    ])

    for (const payload of [d7, d30, d90, member30]) {
      expect(() => DashboardAuditStatsOutputSchema.parse(payload)).not.toThrow()
      expect(payload.kpis).toHaveLength(3)
    }

    expect(() => DashboardOverviewOutputSchema.parse(overview)).not.toThrow()
    expect(() => DashboardOpsStatsOutputSchema.parse(ops)).not.toThrow()
    expect(overview.trend).toEqual(member30.trend)
    expect(overview.kpis).toEqual(member30.kpis.slice(1))
    expect(ops.healthRadar).toHaveLength(5)

    expect(d7.trend.points).toHaveLength(7)
    expect(d30.trend.points).toHaveLength(30)
    expect(d90.trend.points).toHaveLength(13)
    expect(d30.trend.totalOperations).toBeGreaterThan(0)
    expect(d30.trend.totalLogins).toBeGreaterThan(0)
    expect(d30.moduleActivity.items.length).toBeGreaterThan(0)
    expect(d30.moduleActivity.items.length).toBeLessThanOrEqual(5)
    expect(d30.recentActivities.length).toBeGreaterThan(0)
    expect(d30.recentActivities.every((item) => item.actionPath !== '/system/login-logs')).toBe(
      true,
    )

    // SELF_ONLY 成员看到的审计操作数应显著少于超管全量视角
    expect(member30.trend.totalOperations).toBeLessThan(d30.trend.totalOperations)
  })

  it('ops.runtimeStatus 返回健康探针、进程内存/CPU/EventLoop 与 SSE 在线统计', async () => {
    const status = await runAs(getRuntimeStatus())

    expect(() => OpsRuntimeStatusOutputSchema.parse(status)).not.toThrow()
    expect(status.status).toBe('ok')
    expect(status.pid).toBeGreaterThan(0)
    expect(status.memory.rssBytes).toBeGreaterThan(0)
    expect(status.sse.totalConnections).toBe(1)
    expect(status.sse.onlineUsers).toBe(1)
    expect(status.probes.some((probe) => probe.name === 'postgres' && probe.status === 'ok')).toBe(
      true,
    )
  })

  it('ops 缓存治理闭环：总览、脱敏 SCAN、权限版本号刷新、受控前缀清理与越界拒绝', async () => {
    await runAs(
      Effect.gen(function* () {
        const redis = yield* RedisService
        yield* redis.set('authz:v0:u0:demo', '{"secretToken":"never-return-this"}', 300)
        yield* redis.set('ratelimit:ip:10.1.2.3', '9', 60)
        yield* redis.set('ratelimit:ip:10.1.2.4', '4', 60)
        yield* redis.set('cache:dict:region', '["cn"]', 120)
        yield* redis.get('cache:dict:region')

        const overview = yield* getCacheOverview()
        expect(() => OpsCacheOverviewOutputSchema.parse(overview)).not.toThrow()
        expect(overview.mode).toBe('stub')
        expect(overview.totalKeys).toBeGreaterThanOrEqual(4)
        expect(overview.authzVersion).toBe(0)

        const authzKeys = yield* listCacheKeys({
          namespace: 'authz:',
          cursor: '0',
          limit: 20,
        })
        expect(() => ListOpsCacheKeysOutputSchema.parse(authzKeys)).not.toThrow()
        expect(authzKeys.items.some((item) => item.key === 'authz:v0:u0:demo')).toBe(true)
        // 红线：绝不向前端回显任何原始值中的敏感 token
        expect(JSON.stringify(authzKeys)).not.toContain('never-return-this')

        // 1. 刷新全站权限缓存版本号
        const invalidated = yield* invalidateAuthzCache()
        expect(invalidated.previousVersion).toBe(0)
        expect(invalidated.currentVersion).toBe(1)

        // 2. 受控按前缀清理 ratelimit:
        const purgedPrefix = yield* purgeCacheByPrefix({ prefix: 'ratelimit:', maxKeys: 100 })
        expect(purgedPrefix.deletedCount).toBe(2)
        expect(yield* redis.get('ratelimit:ip:10.1.2.3')).toBeNull()
        // authz:ver 与 authz:* 绝不受影响
        expect(yield* redis.getAuthzVersion()).toBe(1)
        expect(yield* redis.get('authz:v0:u0:demo')).toContain('never-return-this')

        // 3. 精确单键清理 cache:dict:region
        const purgedSingle = yield* purgeCacheByPrefix({
          prefix: 'cache:',
          exactKey: 'cache:dict:region',
          maxKeys: 10,
        })
        expect(purgedSingle.deletedCount).toBe(1)
        expect(yield* redis.get('cache:dict:region')).toBeNull()

        // 4. 越界 exactKey（跨前缀/通配符）返回 422 UNPROCESSABLE_ENTITY
        const badExit = yield* Effect.exit(
          purgeCacheByPrefix({
            prefix: 'cache:',
            exactKey: 'authz:ver',
            maxKeys: 10,
          }),
        )
        if (Exit.isSuccess(badExit)) {
          throw new Error('期望越界 exactKey 返回失败，但实际成功')
        }
        const badErr = Cause.squash(badExit.cause) as { code: string; status: number }
        expect(badErr.code).toBe('UNPROCESSABLE_ENTITY')
        expect(badErr.status).toBe(422)
      }),
    )

    // 校验审计日志落库
    const pgDb = drizzle({ client: harness.pg })
    const opsAudits = await pgDb
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.resourceType, 'ops_cache'))
    const actions = new Set(opsAudits.map((row) => row.action))
    expect(actions.has('ops:cache_invalidate')).toBe(true)
    expect(actions.has('ops:cache_purge')).toBe(true)
  })

  it('ops Webhook 运维闭环：分页筛选、详情查询、失败重放、已完成 409 冲突与兜底巡检', async () => {
    const enqueuedBefore = hatchetStub.controller.enqueued.length

    const failedPage = await runAs(
      listWebhookEvents({
        page: 1,
        pageSize: 10,
        sortBy: undefined,
        sortOrder: 'desc',
        status: 'failed',
      }),
    )
    expect(failedPage.items.length).toBeGreaterThan(0)
    const failedEvent = failedPage.items[0]
    expect(failedEvent).toBeDefined()

    const detail = await runAs(getWebhookEventById(failedEvent!.id))
    expect(() => WebhookEventDetailSchema.parse(detail)).not.toThrow()
    expect(detail.payload).toBeTypeOf('object')

    // 1. 重放 failed 事件成功并投递 Hatchet 任务
    const replayed = await runAs(replayWebhookEvent(failedEvent!.id))
    expect(replayed.dispatched).toBe(true)
    expect(replayed.previousStatus).toBe('failed')
    expect(
      hatchetStub.controller.enqueued
        .slice(enqueuedBefore)
        .some(
          (task) =>
            task.taskName === WEBHOOK_PROCESS_TASK &&
            (task.input as { webhookEventId?: string }).webhookEventId === failedEvent!.id,
        ),
    ).toBe(true)

    // 1a. 手工重放必须原子预留（processing_started_at 短租约）并携带预留令牌，禁止并发双派发
    const replayJob = hatchetStub.controller.enqueued
      .slice(enqueuedBefore)
      .find(
        (task) =>
          task.taskName === WEBHOOK_PROCESS_TASK &&
          (task.input as { webhookEventId?: string }).webhookEventId === failedEvent!.id,
      )
    expect(replayJob).toBeDefined()
    const replayInput = replayJob!.input as {
      webhookEventId: string
      replay: { reservedAt: string; attempts: number }
    }
    expect(replayInput.replay.attempts).toBe(failedEvent!.attempts)

    const pgDbForReplay = drizzle({ client: harness.pg })
    const [reservedRow] = await pgDbForReplay
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, failedEvent!.id))
    expect(reservedRow?.status).toBe('failed')
    expect(reservedRow?.processingStartedAt?.epochMilliseconds).toBe(
      Temporal.Instant.from(replayInput.replay.reservedAt).epochMilliseconds,
    )

    // 1b. 正例显式提供真实记录型处理器：消费预留任务后状态跃迁为 processed
    const consumed = await runtime.runPromise(
      Effect.gen(function* () {
        const webhook = yield* WebhookService
        return yield* webhook.processEvent(replayInput.webhookEventId, replayInput.replay)
      }),
    )
    expect(consumed).toEqual({ outcome: 'processed' })
    expect(processedWebhookEvents.some((event) => event.id === failedEvent!.id)).toBe(true)
    const [processedReplayRow] = await pgDbForReplay
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, failedEvent!.id))
    expect(processedReplayRow?.status).toBe('processed')
    expect(processedReplayRow?.processedAt).not.toBeNull()

    // 2. 重放 processed 事件必须返回 409 STATE_TRANSITION_CONFLICT
    const processedPage = await runAs(
      listWebhookEvents({
        page: 1,
        pageSize: 5,
        sortBy: undefined,
        sortOrder: 'desc',
        status: 'processed',
      }),
    )
    const processedEvent = processedPage.items[0]
    expect(processedEvent).toBeDefined()

    const conflictExit = await runAs(Effect.exit(replayWebhookEvent(processedEvent!.id)))
    if (Exit.isSuccess(conflictExit)) {
      throw new Error('期望重放已完成事件返回 409 冲突，但实际成功')
    }
    const conflictErr = Cause.squash(conflictExit.cause) as { code: string; status: number }
    expect(conflictErr.code).toBe('STATE_TRANSITION_CONFLICT')
    expect(conflictErr.status).toBe(409)

    // 3. 手工触发兜底巡检，捞取滞留 received / 可重试 failed 事件重新入队
    const reconciled = await runAs(
      reconcileWebhooks({ limit: 20, staleAfterSeconds: 30, maxAttempts: 5 }),
    )
    expect(reconciled.requeued).toBeGreaterThan(0)
    expect(reconciled.eventIds).toHaveLength(reconciled.requeued)

    // 4. 审计日志已记录重放与巡检操作
    const pgDb = drizzle({ client: harness.pg })
    const webhookAudits = await pgDb
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.resourceType, 'webhook_event'))
    const webhookActions = new Set(webhookAudits.map((row) => row.action))
    expect(webhookActions.has('ops:webhook_replay')).toBe(true)
    expect(webhookActions.has('ops:webhook_reconcile')).toBe(true)
  })
})
