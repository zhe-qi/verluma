import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server'
import type { SQL } from 'drizzle-orm'
import { Context, type Layer, type Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { AuthContribution } from '#infra/auth.layer'
import type { AuthzService } from '#infra/authz.layer'
import type { DbService, DrizzleDb } from '#infra/db.layer'
import type { AppEnv, EnvService } from '#infra/env'
import type { HatchetService, RegisteredEffectTask } from '#infra/hatchet.layer'
import type { IdempotencyService } from '#infra/idempotency.layer'
import type { RedisService } from '#infra/redis.layer'
import type { SecurityLogEvent } from '#infra/security-log-event'
import type { SessionStoreService } from '#infra/session-store'
import type { StorageService } from '#infra/storage.layer'
import type { WebhookService } from '#infra/webhook.layer'
import type {
  ApprovalBusinessRegistration,
  ApprovalOrganizationRegistration,
} from '#shared/approval-bindings'
import type { DataScopePlan } from '#shared/data-scope/plan'
import type { AppError } from '#shared/errors'
import type { CurrentActor } from '#shared/request-context'
import type { SseHubLayerOptions } from '#shared/sse-hub'
import {
  ResourcePurposeSchema,
  type NoticeType,
  type ResourcePurpose,
} from '@verluma/contract/enums'

import type { buildModuleLayers } from '../composition/modules.gen.ts'
import type { ModuleHttpPlugin } from '../http/app.ts'

type RouterServices<ModuleServices = never> = CoreRouterServices | ModuleRegistry | ModuleServices

export type AppRouterServices = RouterServices<Layer.Success<ReturnType<typeof buildModuleLayers>>>

export type CoreRouterServices =
  | DbService
  | AuditService
  | AuthzService
  | EnvService
  | HatchetService
  | IdempotencyService
  | RedisService
  | SessionStoreService
  | StorageService
  | WebhookService

type DbRead<A> = Effect.Effect<A, AppError, DbService>

/** 归属查询、锁和写入均复用调用方事务。SQL 表达式可直接参与分页与行级过滤。 */
export interface ScopeStrategy {
  readonly principalScopeSql: (userId: SQL) => {
    readonly subtreeDeptIds: SQL<Record<string, string[]>>
    readonly customDeptIds: SQL<Record<string, string[]>>
    readonly overrideDeptIds: SQL<string[]>
  }
  readonly membership: (userId: SQL) => {
    userDepartmentId: SQL<string | null>
    userDepartmentIds: SQL<string[]>
    userMemberships: SQL<{ id: string; code: string; name: string }[]>
    userDepartment: SQL<{ id: string; code: string; name: string } | null>
  }
  /** 返回指定 uuid[] 对应的单列用户 ID 集合，供范围过滤与受众关联复用。 */
  readonly departmentMembers: (departmentIds: SQL) => SQL
  readonly filterUsers: (include: string | undefined, exclude: string | undefined) => SQL
  readonly countMembers: (
    scope: DataScopePlan,
  ) => DbRead<{ key: string; label: string; code: string; count: number; total: number }[]>
  readonly lockDepartments: (
    ids: readonly string[],
    activeOnly?: boolean,
  ) => DbRead<{ id: string; name?: string }[]>
  readonly findActiveDepartmentsByCodes: (
    codes: readonly string[],
  ) => DbRead<{ id: string; code: string }[]>
  readonly lockDepartmentByCode: (code: string) => DbRead<{ id: string } | null>
  readonly loadRoleDepartments: (ids: readonly string[]) => DbRead<Map<string, string[]>>
  readonly setRoleDepartments: (roleId: string, ids: readonly string[]) => DbRead<void>
  readonly setUserDepartments: (
    id: string,
    primaryId: string | null,
    departmentIds: readonly string[],
  ) => DbRead<void>
  readonly removeUsers: (ids: readonly string[]) => DbRead<void>
  readonly findVisibleDepartmentCandidates: (
    keyword: string,
  ) => Effect.Effect<
    { id: string; code: string; name: string }[],
    AppError,
    DbService | CurrentActor | AuthzService
  >
}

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
    viewer: { userId: string; departmentIds: readonly string[]; roleIds: readonly string[] },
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
  /** 生成器静态读取字面量。可裁剪模块的绑定实现自动计入交付文件。 */
  readonly registry?: {
    readonly bindings?: readonly (`admin:${string}` | `contract:${string}`)[]
    readonly provider?: 'ai' | 'external'
    readonly adminFeature?: string
    readonly schemaOnly?: true
    readonly assetDirectories?: readonly string[]
  }
  /**
   * 模块独占的文件集合（glob，相对仓库根）。声明了 `files` 的模块才是可裁剪模块：
   * 派生工程按「包含时复制」交付，删除模块时整体移除这些文件。
   */
  readonly files?: readonly string[]
  /**
   * 不参与 `updated_at` 触发器的表名（append-only 事实表由所属模块声明）。
   * 生成器据此产出 `scripts/template/initial-guards.gen.sql`；未安装该模块时不会出现其表名。
   */
  readonly guardExempt?: readonly string[]
  readonly contributes?: {
    /** 认证服务在模块 Layer 之前构建，只在装配时提供 SDK 插件及其模型。 */
    readonly auth?: (env: AppEnv) => AuthContribution | undefined
    readonly httpPlugins?: readonly ModuleHttpPlugin[]
    readonly layers?: readonly ((env: AppEnv) => Layer.Layer<Services, Error, RouterServices>)[]
    /** tasks.ts 始终按目录约定注册，此处可贡献额外任务。 */
    readonly tasks?: () => readonly RegisteredEffectTask<RouterServices<Services>>[]
    /** 新用途使用「模块 id.用途名」。注册后资源列表按归属展示，签名器仍需检查本模块的业务权限。 */
    readonly resourceDownloaders?: readonly ResourceDownloader[]
    readonly scopeStrategy?: ScopeStrategy
    /** 先确定租户，持有部门写锁后在同一事务内检查引用。 */
    readonly departmentReference?: Effect.Effect<
      | {
          tenantId: string
          assertUnused: (departmentId: string) => DbRead<void>
        }
      | undefined,
      AppError
    >
    readonly approvalBusinessAdapters?: readonly ApprovalBusinessRegistration[]
    readonly approvalRequirement?: (
      businessType: string,
    ) => Effect.Effect<boolean, AppError, DbService>
    readonly approvalOrganization?: ApprovalOrganizationRegistration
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

export function moduleScopeStrategy(manifest?: {
  readonly contributes?: { readonly scopeStrategy?: ScopeStrategy }
}): ScopeStrategy | undefined {
  return manifest?.contributes?.scopeStrategy
}

export function moduleLayers<S = never>(manifest: ModuleManifest<S>, env: AppEnv) {
  return (manifest.contributes?.layers ?? []).map((layer) => layer(env))
}

export function moduleTasks<S = never>(manifest: ModuleManifest<S>) {
  return manifest.contributes?.tasks?.() ?? []
}

// 装配时拒绝模型、插件和协议入口冲突。动态路径有多个所有者时一律封闭。
export function combineAuthContributions(
  entries: readonly AuthContribution[],
): AuthContribution | undefined {
  if (!entries.length) {
    return undefined
  }
  const plugins = entries.flatMap((entry) => entry.plugins)
  const schemas = entries.flatMap((entry) => Object.entries(entry.schema))
  const discoveryPaths = entries.flatMap((entry) => entry.discoveryPaths)
  const protocolPaths = entries.flatMap((entry) => entry.protocolPaths)
  const verifiers = entries.flatMap((entry) => (entry.verifier ? [entry.verifier] : []))
  for (const keys of [
    plugins.map((plugin) => plugin.id),
    schemas.map(([key]) => key),
    [...discoveryPaths, ...protocolPaths],
  ]) {
    if (new Set(keys).size !== keys.length) {
      throw new Error('认证插件、模型或协议路径重复注册')
    }
  }
  if (verifiers.length > 1) {
    throw new Error('外部访问令牌验证器重复注册')
  }
  return {
    plugins,
    schema: Object.fromEntries(schemas),
    discoveryPaths,
    protocolPaths,
    disabledPaths: [...new Set(entries.flatMap((entry) => entry.disabledPaths))],
    route(path) {
      let owner: ReturnType<AuthContribution['route']>
      for (const entry of entries) {
        const mode = entry.route(path)
        if (mode) {
          if (owner) {
            return 'blocked'
          }
          owner = mode
        }
      }
      return owner
    },
    adapt: (base, db) => entries.reduce((adapter, entry) => entry.adapt(adapter, db), base),
    ...(verifiers[0] && { verifier: verifiers[0] }),
  }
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
  const auth = contributions.flatMap((c) => (c?.auth ? [c.auth] : []))
  const downloaders = new Map<ResourcePurpose, ResourceDownloader['download']>()
  for (const manifest of manifests) {
    for (const entry of manifest.contributes?.resourceDownloaders ?? []) {
      if (
        !ResourcePurposeSchema.safeParse(entry.purpose).success ||
        ['general', 'avatar', 'import_source'].includes(entry.purpose) ||
        (entry.purpose.includes('.') && !entry.purpose.startsWith(`${manifest.id}.`))
      ) {
        throw new Error(`无效的资源下载用途：${entry.purpose}`)
      }
      if (downloaders.has(entry.purpose)) {
        throw new Error(`资源下载用途重复注册：${entry.purpose}`)
      }
      downloaders.set(entry.purpose, entry.download)
    }
  }
  const audiences = contributions.flatMap((c) =>
    c?.sseNoticeAudience ? [c.sseNoticeAudience] : [],
  )
  if (audiences.length > 1) {
    throw new Error('公告受众重复注册')
  }
  const approvalBusinessAdapters = contributions.flatMap((c) => c?.approvalBusinessAdapters ?? [])
  const approvalBusinessTypes = new Set(
    approvalBusinessAdapters.map((adapter) => adapter.businessType),
  )
  if (approvalBusinessTypes.size !== approvalBusinessAdapters.length) {
    throw new Error('审批业务类型重复注册')
  }
  const approvalRequirements = contributions.flatMap((c) =>
    c?.approvalRequirement ? [c.approvalRequirement] : [],
  )
  if (approvalRequirements.length > 1) {
    throw new Error('审批生效规则重复注册')
  }
  const departmentReferences = contributions.flatMap((c) =>
    c?.departmentReference ? [c.departmentReference] : [],
  )
  if (departmentReferences.length > 1) {
    throw new Error('部门引用校验重复注册')
  }
  const approvalOrganizations = contributions.flatMap((c) =>
    c?.approvalOrganization ? [c.approvalOrganization] : [],
  )
  if (approvalOrganizations.length > 1) {
    throw new Error('审批组织负责人重复注册')
  }
  return {
    auth: (env: AppEnv) =>
      combineAuthContributions(
        auth.flatMap((factory) => {
          const extension = factory(env)
          return extension ? [extension] : []
        }),
      ),
    departmentReference: departmentReferences[0],
    approvalBusinessAdapters,
    approvalRequirement: approvalRequirements[0],
    approvalOrganization: approvalOrganizations[0],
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
