import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server'
import type { SQL } from 'drizzle-orm'
import { Context, type Layer, type Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { AuthzService } from '#infra/authz.layer'
import type { DbService, DrizzleDb } from '#infra/db.layer'
import type { AppEnv, EnvService } from '#infra/env'
import type { HatchetService, RegisteredEffectTask } from '#infra/hatchet.layer'
import type { IdempotencyService } from '#infra/idempotency.layer'
import type { RedisService } from '#infra/redis.layer'
import type { SecurityLogEvent } from '#infra/security-log-event'
import type { StorageService } from '#infra/storage.layer'
import type { WebhookService } from '#infra/webhook.layer'
import type { AppError } from '#shared/errors'
import type { CurrentActor } from '#shared/request-context'
import type { SseHubLayerOptions } from '#shared/sse-hub'
import type { NoticeType, ResourcePurpose } from '@verluma/contract/enums'

import type { ModuleHttpPlugin } from '../http/app.ts'

export type CoreRouterServices =
  | DbService
  | AuditService
  | AuthzService
  | EnvService
  | HatchetService
  | IdempotencyService
  | RedisService
  | StorageService
  | WebhookService

type DbRead<A> = Effect.Effect<A, AppError, DbService>

/** 先按配置生成留存条件，选择归档候选与最终删除时均在当前 SQL 中复验。 */
interface AuditRetention {
  readonly eligibleForDeletion: (
    now: Temporal.Instant,
  ) => DbRead<(db: DrizzleDb) => SQL | undefined>
  readonly archiveFields?: (
    auditIds: readonly string[],
  ) => DbRead<ReadonlyMap<string, Pick<SecurityLogEvent, 'aiExecutionIds'>>>
}

interface MetricWindow {
  readonly currentStartMs: number
  readonly previousStartMs: number
  readonly endMs: number
  readonly bucketMs: number
  readonly bucketCount: number
}

interface DashboardMetrics {
  readonly asyncTasks?: (window: MetricWindow) => DbRead<
    readonly {
      source: 'export' | 'import' | 'webhook'
      bucketIndex: number
      successCount: number
      failureCount: number
    }[]
  >
  readonly noticeReach?: () => DbRead<{
    publishedCount: number
    expectedReads: number
    actualReads: number
  }>
  readonly recentNotices?: (
    viewer: { userId: string; departmentId: string | null; roleIds: readonly string[] },
    limit: number,
  ) => DbRead<
    readonly {
      id: string
      title: string
      noticeType: NoticeType
      publishedAt: Temporal.Instant | null
      createdAt: Temporal.Instant
    }[]
  >
}

interface ResourceDownloader {
  readonly purpose: ResourcePurpose
  readonly download: (resourceId: string) => Effect.Effect<
    {
      resourceId: string
      downloadUrl: string
      expiresAt: string
    },
    AppError,
    CoreRouterServices | CurrentActor
  >
}

/** 清单导出名为 moduleManifest，id 和 deps 使用字符串字面量以便生成时裁剪整个导入。 */
export interface ModuleManifest<Services = never> {
  readonly id: string
  readonly deps?: readonly string[]
  readonly contributes?: {
    readonly httpPlugins?: readonly ModuleHttpPlugin[]
    readonly layers?: readonly ((
      env: AppEnv,
    ) => Layer.Layer<Services, Error, CoreRouterServices | ModuleRegistry>)[]
    /** tasks.ts 始终按目录约定注册，此处可贡献额外任务。 */
    readonly tasks?: () => readonly RegisteredEffectTask<
      CoreRouterServices | ModuleRegistry | Services
    >[]
    readonly resourceDownloaders?: readonly ResourceDownloader[]
    readonly auditRetention?: AuditRetention
    readonly mcpEnhancers?: readonly ((
      server: McpServer,
      tools: Record<string, RegisteredTool>,
    ) => void)[]
    readonly sseNoticeAudience?: NonNullable<
      SseHubLayerOptions<DbService>['filterNoticeRecipients']
    >
    readonly dashboardMetrics?: DashboardMetrics
  }
}

export function moduleLayers<S = never>(manifest: ModuleManifest<S>, env: AppEnv) {
  return (manifest.contributes?.layers ?? []).map((layer) => layer(env))
}

export function moduleTasks<S = never>(manifest: ModuleManifest<S>) {
  return manifest.contributes?.tasks?.() ?? []
}

/** 同一用途或受众只能由一个模块负责，重复注册属于启动错误。 */
export function createModuleRegistry(
  manifests: readonly {
    readonly id: string
    readonly contributes?: Omit<NonNullable<ModuleManifest['contributes']>, 'tasks'> & {
      readonly tasks?: () => readonly RegisteredEffectTask<unknown>[]
    }
  }[],
  installedModuleIds: readonly string[],
) {
  const contributions = manifests.map((m) => m.contributes)
  const downloaders = new Map<ResourcePurpose, ResourceDownloader['download']>()
  for (const entry of contributions.flatMap((c) => c?.resourceDownloaders ?? [])) {
    if (downloaders.has(entry.purpose)) {
      throw new Error(`资源下载用途重复注册：${entry.purpose}`)
    }
    downloaders.set(entry.purpose, entry.download)
  }
  const audiences = contributions.flatMap((c) =>
    c?.sseNoticeAudience ? [c.sseNoticeAudience] : [],
  )
  if (audiences.length > 1) {
    throw new Error('公告受众重复注册')
  }
  return {
    installedModuleIds,
    activeModuleIds: manifests.map((m) => m.id),
    httpPlugins: contributions.flatMap((c) => c?.httpPlugins ?? []),
    resourceDownloaders: downloaders as ReadonlyMap<
      ResourcePurpose,
      ResourceDownloader['download']
    >,
    auditRetention: contributions.flatMap((c) => c?.auditRetention ?? []),
    mcpEnhancers: contributions.flatMap((c) => c?.mcpEnhancers ?? []),
    sseNoticeAudience: audiences[0],
    dashboardMetrics: contributions.flatMap((c) => c?.dashboardMetrics ?? []),
  }
}

export class ModuleRegistry extends Context.Service<
  ModuleRegistry,
  ReturnType<typeof createModuleRegistry>
>()('@verluma/api/ModuleRegistry') {}
