import { createHash } from 'node:crypto'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'

import { Clock, Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import type { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { cachedJson } from '#shared/cache'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { resolveDataScope, type DataScopePlan } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  WORKBENCH_PRESET_REVISION,
  SaveWorkbenchInputSchema,
  WorkbenchDefinitionSchema,
  WorkbenchReceiptSchema,
  applyWorkbenchEdits,
  createWorkbenchPreset,
  projectWorkbench,
  workbenchBoard,
  isPermission,
  type SelectWorkbenchInputSchema,
  type WorkbenchHistoryInputSchema,
  type WorkbenchCapabilities,
  type SaveWorkbenchInput,
  type WorkbenchView,
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  type DashboardOverviewInput,
} from '@verluma/contract'

import {
  buildDashboardAuditStats,
  buildDashboardOpsStats,
  buildDashboardOverview,
  RECENT_ACTIVITY_LIMIT,
  resolveDashboardWindow,
  type DashboardWindow,
} from './logic.ts'
import {
  appendVersion,
  canAppendVersion,
  changeSelection,
  getOwnedVersion,
  getSelection,
  getWorkbenchReceipt,
  listWorkbenchVersions,
  lockWorkbenchOwner,
  countDashboardUsersRepo,
  getActiveUserBucketCountsRepo,
  getActiveUserCountsRepo,
  getAuditBucketCountsRepo,
  getAuditTopModulesRepo,
  getLoginBucketStatsRepo,
  getLoginClientDistributionRepo,
  listRecentAuditRowsRepo,
  listRecentFailedLoginRowsRepo,
} from './repo.ts'

function logStatQueries(scope: DataScopePlan, window: DashboardWindow) {
  return {
    auditBucketRows: getAuditBucketCountsRepo(scope, window),
    auditTopModules: getAuditTopModulesRepo(scope, window),
    loginBucketRows: getLoginBucketStatsRepo(scope, window),
    clientChannelRows: getLoginClientDistributionRepo(scope, window),
    recentAuditRows: listRecentAuditRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
    recentFailedLoginRows: listRecentFailedLoginRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
  }
}

export const getDashboardOverview = Effect.fn('dashboard.overview')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const registry = yield* ModuleRegistry
  const viewer = {
    userId: actor.id,
    departmentIds: actor.departmentIds ?? [],
    roleIds: [...new Set(actor.roles.map((role) => role.id))],
  }
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* Effect.all(
    {
      ...logStatQueries({ kind: 'SELF', ownerId: actor.id }, window),
      recentNotices: Effect.all(
        registry.dashboardMetrics.flatMap(({ recentNotices }) =>
          recentNotices ? [recentNotices(viewer, RECENT_ACTIVITY_LIMIT)] : [],
        ),
        { concurrency: 5 },
      ),
    },
    { concurrency: 5 },
  )
  return buildDashboardOverview({ window, ...stats, recentNotices: stats.recentNotices.flat() })
})

const DASHBOARD_AUDIT_CACHE_TTL_SECONDS = 15

function buildAuditStatsCacheKey(
  range: DashboardOverviewInput['range'],
  scope: DataScopePlan,
): string {
  return match(scope)
    .with({ kind: 'NONE' }, () => `cache:dashboard:audit:v1:${range}:none`)
    .with({ kind: 'ALL' }, () => `cache:dashboard:audit:v1:${range}:all`)
    .with({ kind: 'SELF' }, ({ ownerId }) => `cache:dashboard:audit:v1:${range}:self:${ownerId}`)
    .with(
      { kind: 'DEPT' },
      ({ departmentId, ownerId }) =>
        `cache:dashboard:audit:v1:${range}:dept:${departmentId}:${ownerId}`,
    )
    .with({ kind: 'DEPT_SET' }, ({ departmentIds, ownerId }) => {
      const digest = createHash('sha256')
        .update([...departmentIds].sort().join(','))
        .digest('hex')
        .slice(0, 16)
      return `cache:dashboard:audit:v1:${range}:deptset:${digest}:${ownerId}`
    })
    .exhaustive()
}

const loadDashboardAuditStats = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  range: DashboardOverviewInput['range'],
) {
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, range)
  const { activeUserCounts, currentBucketUsers, ...stats } = yield* Effect.all(
    {
      ...logStatQueries(scope, window),
      activeUserCounts: getActiveUserCountsRepo(scope, window),
      currentBucketUsers: getActiveUserBucketCountsRepo(scope, window),
    },
    { concurrency: 5 },
  )
  return buildDashboardAuditStats({
    window,
    ...stats,
    activeUsers: { ...activeUserCounts, currentBucketUsers },
  })
})

export const getDashboardAuditStats = Effect.fn('dashboard.auditStats')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const scope = resolveDataScope(actor, 'audit:read')
  const result = yield* cachedJson(
    buildAuditStatsCacheKey(input.range, scope),
    DashboardAuditStatsOutputSchema,
    { ttlSeconds: DASHBOARD_AUDIT_CACHE_TTL_SECONDS },
    loadDashboardAuditStats(scope, input.range),
  )
  return result!
})

const loadDashboardOpsStats = Effect.fnUntraced(function* (
  input: DashboardOverviewInput,
  registry: ModuleRegistry['Service'],
) {
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const { asyncTaskRows, userCounts, reachRows } = yield* Effect.all(
    {
      asyncTaskRows: Effect.all(
        registry.dashboardMetrics.flatMap(({ asyncTasks }) =>
          asyncTasks ? [asyncTasks(window)] : [],
        ),
        { concurrency: 5 },
      ),
      userCounts: countDashboardUsersRepo(),
      reachRows: Effect.all(
        registry.dashboardMetrics.flatMap(({ noticeReach }) =>
          noticeReach ? [noticeReach()] : [],
        ),
        { concurrency: 5 },
      ),
    },
    { concurrency: 5 },
  )
  const noticeReach = reachRows.reduce(
    (sum, row) => ({
      publishedCount: sum.publishedCount + row.publishedCount,
      expectedReads: sum.expectedReads + row.expectedReads,
      actualReads: sum.actualReads + row.actualReads,
    }),
    { publishedCount: 0, expectedReads: 0, actualReads: 0 },
  )
  return buildDashboardOpsStats({
    window,
    asyncTaskRows: asyncTaskRows.length > 0 ? asyncTaskRows.flat() : null,
    userCounts,
    noticeReach: reachRows.length > 0 ? noticeReach : null,
  })
})

export const getDashboardOpsStats = Effect.fn('dashboard.opsStats')(function* (
  input: DashboardOverviewInput,
) {
  const redis = yield* RedisService
  const registry = yield* ModuleRegistry
  // 只有全站运维指标共享缓存。Redis 写入失败时复用本次已完成的查询，避免重复聚合。
  const load = yield* Effect.cached(loadDashboardOpsStats(input, registry))
  const snapshot = yield* redis
    .getOrSetJson(
      `dashboard:ops:v2:${registry.activeModuleIds.join(',')}:${input.range}`,
      DashboardOpsStatsOutputSchema,
      { ttlSeconds: 15 },
      load,
    )
    .pipe(Effect.catch(() => load))
  return snapshot ?? (yield* load)
})

const conflict = () => appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '工作台' })
const readOnly = () => process.env['WORKBENCH_READ_ONLY'] === 'true'

const access = Effect.fnUntraced(function* (lock = false, ai = false) {
  const { id } = yield* CurrentActor
  if (lock) {
    yield* lockWorkbenchOwner(id)
  }
  const user = yield* loadPrincipalFromDb(id, true)
  if (!user || user.isDisabled) {
    return yield* appError('UNAUTHORIZED')
  }
  if (user.mustChangePassword) {
    return yield* appError('PASSWORD_CHANGE_REQUIRED')
  }
  if (
    !user.twoFactorEnabled &&
    requiresTwoFactor(user, Option.getOrUndefined(yield* Effect.serviceOption(EnvService)))
  ) {
    return yield* appError('TWO_FACTOR_REQUIRED')
  }
  const authz = yield* AuthzService
  const allowed: readonly string[] = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(user),
    GLOBAL_RESOURCE,
    ['audit:read', 'ops:read', 'ai:use'].filter(isPermission),
  )
  if (ai && !allowed.includes('ai:use')) {
    return yield* appError('FORBIDDEN', { action: 'ai:use' })
  }
  const caps = { audit: allowed.includes('audit:read'), ops: allowed.includes('ops:read') }
  return {
    id,
    caps,
    presetRevision: [WORKBENCH_PRESET_REVISION, Number(caps.audit), Number(caps.ops)].join('-'),
  }
})

const loadVersion = Effect.fnUntraced(function* (
  id: string,
  versionId: string | null,
  caps: WorkbenchCapabilities,
) {
  if (!versionId) {
    return {
      versionId: null,
      sourceVersionId: null,
      title: '系统预设',
      createdAt: null,
      definition: createWorkbenchPreset(caps),
    }
  }
  const row = yield* getOwnedVersion(id, versionId)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '工作台版本' })
  }
  const parsed = WorkbenchDefinitionSchema.safeParse(row.definition)
  if (!parsed.success) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      message: '工作台版本暂时无法读取',
    })
  }
  return { ...row, createdAt: row.createdAt.toString(), definition: parsed.data }
})

// 一次选用产生的新版本不能沿用旧占位执行删除，也不向客户端返回原始卡片标识。
function versionPlaceholder(versionId: string | null) {
  return (id: string, position: number) =>
    'hidden-' +
    createHash('sha256')
      .update(JSON.stringify([versionId, id, position]))
      .digest('hex')
      .slice(0, 24)
}

const view = Effect.fnUntraced(function* (preview?: string | null) {
  const { id, caps, presetRevision } = yield* access()
  const choice = yield* getSelection(id)
  const version = yield* loadVersion(id, preview === undefined ? choice.versionId : preview, caps)
  return {
    ...version,
    definition: projectWorkbench(version.definition, caps, versionPlaceholder(version.versionId)),
    revision: choice.revision,
    presetRevision,
    readOnly: readOnly(),
  } satisfies WorkbenchView
})
export const workbench = Effect.fn('dashboard.workbench')(() => view())
export const workbenchPreview = Effect.fn('dashboard.workbenchPreview')(
  ({ versionId }: { versionId: string | null }) => view(versionId),
)

export const workbenchHistory = Effect.fn('dashboard.workbenchHistory')(function* ({
  page,
  pageSize,
}: z.infer<typeof WorkbenchHistoryInputSchema>) {
  const actor = yield* CurrentActor
  return yield* listWorkbenchVersions(actor.id, page, pageSize)
})

export const workbenchReceipt = Effect.fn('dashboard.workbenchReceipt')(function* (
  requestId: string,
) {
  const { id } = yield* CurrentActor
  const row = yield* getWorkbenchReceipt(id, requestId)
  if (!row) {
    return null
  }
  const { requestHash: _, ...receipt } = row
  return WorkbenchReceiptSchema.parse(receipt)
})

function unavailable() {
  return appError('BAD_REQUEST', undefined, { message: '工作台暂时只读，请稍后再试' })
}

export const selectWorkbench = Effect.fn('dashboard.selectWorkbench')(function* ({
  versionId,
  revision,
}: z.infer<typeof SelectWorkbenchInputSchema>) {
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      if (readOnly()) {
        return yield* unavailable()
      }
      const { id, caps, presetRevision } = yield* access(true)
      const version = yield* loadVersion(id, versionId, caps)
      const next = yield* changeSelection(id, versionId, revision)
      if (!next) {
        return yield* conflict()
      }
      return {
        ...version,
        revision: next,
        presetRevision,
        definition: projectWorkbench(
          version.definition,
          caps,
          versionPlaceholder(version.versionId),
        ),
        readOnly: false,
      }
    }),
  )
})

export const saveWorkbench = Effect.fn('dashboard.saveWorkbench')(function* (
  input: SaveWorkbenchInput,
  conversationId?: string,
) {
  const parsed = SaveWorkbenchInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const { data } = parsed
  // 严格对象解析固定键顺序，编辑数组保留原顺序；不记录编辑原文。
  const requestHash = createHash('sha256')
    .update(JSON.stringify([conversationId ?? null, data]))
    .digest('hex')
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const { id, caps, presetRevision } = yield* access(true, !!conversationId)
      const previous = yield* getWorkbenchReceipt(id, data.requestId)
      if (previous) {
        if (previous.requestHash !== requestHash) {
          return yield* appError('CONFLICT', { resource: '工作台请求标识' })
        }
        const { requestHash: _, ...receipt } = previous
        return receipt
      }
      if (readOnly()) {
        return yield* unavailable()
      }
      const { sourceVersionId, edits, requestId } = data
      const base = yield* loadVersion(id, sourceVersionId, caps)
      if (!sourceVersionId && data.presetRevision !== presetRevision) {
        return yield* conflict()
      }
      const choice = yield* getSelection(id)
      const selected = data.mode === 'select'
      if (selected && (choice.revision !== data.revision || choice.versionId !== sourceVersionId)) {
        return yield* conflict()
      }
      const definition = yield* Effect.try({
        try: () =>
          WorkbenchDefinitionSchema.parse(
            applyWorkbenchEdits(base.definition, edits, caps, versionPlaceholder(sourceVersionId)),
          ),
        catch: () =>
          appError('BAD_REQUEST', undefined, {
            message: '工作台编辑无效，请核对当前版本和组件权限',
          }),
      })
      if (isDeepStrictEqual(base.definition, definition)) {
        return yield* appError('BAD_REQUEST', undefined, { message: '工作台没有变化' })
      }
      if (!(yield* canAppendVersion(id))) {
        return yield* appError('RATE_LIMITED', { retryAfterSeconds: 60 })
      }
      const period = workbenchBoard(definition).props.range
      const receipt = yield* appendVersion({
        userId: id,
        sourceVersionId,
        presetRevision: sourceVersionId ? null : presetRevision,
        requestId,
        requestHash,
        conversationId,
        definition,
        selected,
        revision: choice.revision + Number(selected),
        title: `个人工作台 · 近${period.slice(0, -1)} 天`,
      })
      if (!receipt) {
        return yield* appError('INTERNAL_SERVER_ERROR')
      }
      if (selected && !(yield* changeSelection(id, receipt.versionId, data.revision))) {
        return yield* conflict()
      }
      return receipt
    }),
  )
})
