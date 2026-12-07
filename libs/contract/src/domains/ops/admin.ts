import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import { DashboardOpsStatsOutputSchema, DashboardOverviewInputSchema } from '../dashboard/schema.ts'
import {
  InvalidateAuthzCacheOutputSchema,
  ListOpsCacheKeysInputSchema,
  ListOpsCacheKeysOutputSchema,
  ListWebhookEventsInputSchema,
  ListWebhookEventsOutputSchema,
  OpsCacheOverviewOutputSchema,
  OpsRuntimeStatusOutputSchema,
  PurgeCacheByPrefixInputSchema,
  PurgeCacheByPrefixOutputSchema,
  ReconcileWebhooksInputSchema,
  ReconcileWebhooksOutputSchema,
  ReplayWebhookEventOutputSchema,
  WebhookEventDetailSchema,
  WebhookEventIdInputSchema,
} from './schema.ts'

export const contract = {
  runtimeStatus: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/runtime',
        summary: '获取进程运行态监控（健康探针、内存、CPU、Event Loop 延迟与 SSE 在线统计）',
        tags: ['系统运维'],
      }),
    )
    .output(OpsRuntimeStatusOutputSchema),

  cacheOverview: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/cache/overview',
        summary: '获取 Redis 缓存概览（运行模式、版本、内存、键总数、命中率与全局权限缓存版本）',
        tags: ['系统运维'],
      }),
    )
    .output(OpsCacheOverviewOutputSchema),

  listCacheKeys: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/cache/keys',
        summary: '基于 SCAN 游标按受控命名空间分页浏览 Redis 缓存键（严禁回显原始敏感值）',
        tags: ['系统运维'],
      }),
    )
    .input(ListOpsCacheKeysInputSchema)
    .output(ListOpsCacheKeysOutputSchema),

  invalidateAuthzCache: audited(
    adminProcedure('ops:write')
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ops/cache/invalidate-authz',
          summary: '递增全局权限缓存版本号（authz:ver）一键刷新全站权限缓存',
          tags: ['系统运维'],
        }),
      )
      .output(InvalidateAuthzCacheOutputSchema),
    { resource: 'ops_cache', action: 'ops:cache_invalidate' },
  ),

  purgeCacheByPrefix: audited(
    adminProcedure('ops:write')
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ops/cache/purge',
          summary: '在受控白名单命名空间内按单键或前缀分批 UNLINK 清理缓存',
          tags: ['系统运维'],
        }),
      )
      .input(PurgeCacheByPrefixInputSchema)
      .output(PurgeCacheByPrefixOutputSchema),
    { resource: 'ops_cache', action: 'ops:cache_purge' },
  ),

  listWebhookEvents: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/webhooks',
        summary: '分页筛选查询第三方 Webhook 回调事件列表',
        tags: ['系统运维'],
      }),
    )
    .input(ListWebhookEventsInputSchema)
    .output(ListWebhookEventsOutputSchema),

  getWebhookEventById: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/webhooks/{id}',
        summary: '查看单条 Webhook 回调事件完整 JSON 载荷、重试次数与错误详情',
        tags: ['系统运维'],
      }),
    )
    .input(WebhookEventIdInputSchema)
    .output(WebhookEventDetailSchema),

  replayWebhookEvent: audited(
    adminProcedure('ops:write')
      .errors(pickOrpcErrors(['STATE_TRANSITION_CONFLICT', 'UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ops/webhooks/{id}/replay',
          summary: '对失败（failed）或滞留（received）状态的 Webhook 事件执行手工重放',
          tags: ['系统运维'],
        }),
      )
      .input(WebhookEventIdInputSchema)
      .output(ReplayWebhookEventOutputSchema),
    { resource: 'webhook_event', action: 'ops:webhook_replay' },
  ),

  reconcileWebhooks: audited(
    adminProcedure('ops:write')
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ops/webhooks/reconcile',
          summary: '手工触发 Webhook 滞留与可重试失败事件的兜底补漏巡检',
          tags: ['系统运维'],
        }),
      )
      .input(ReconcileWebhooksInputSchema)
      .output(ReconcileWebhooksOutputSchema),
    { resource: 'webhook_event', action: 'ops:webhook_reconcile' },
  ),

  dashboardStats: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ops/dashboard-stats',
        summary: '获取全站异步任务健康度与平台治理指标',
        tags: ['系统运维'],
      }),
    )
    .input(DashboardOverviewInputSchema)
    .output(DashboardOpsStatsOutputSchema),
}
