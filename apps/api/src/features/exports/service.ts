import { Cause, Clock, Effect, Exit, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService, defineTaskDescriptor, isRetryableTaskFailure } from '#infra/hatchet.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { InboxService } from '#infra/inbox.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { StorageService } from '#infra/storage.layer'
import { requireTransferFormat, transferFormats } from '#infra/table-capabilities'
import {
  requireTransferAdmission,
  transferPolicy,
  verifyTransferPolicy,
  runTransferStage,
  transferTimedOut,
} from '#infra/transfer-policy'
import { verifyStoredArtifact } from '#infra/transfer-sheet'
import { lockApprovalBusinessActor, requiresApproval } from '#shared/approval-bindings'
import { ApprovalWithdrawn } from '#shared/approval-withdrawn'
import type { ProposalExports } from '#shared/controlled-export'
import { currentInstant } from '#shared/current-instant'
import {
  authorizeAction,
  toAuthzPrincipalSlice,
  type AuthenticatedUser,
} from '#shared/data-scope/access'
import { resolveDataScope } from '#shared/data-scope/plan'
import { AppError, appError, isAppErrorLike } from '#shared/errors'
import { withJobClaim, type RunAttempt } from '#shared/job-attempt'
import { digest } from '#shared/json-digest'
import { reauthorizeActor } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import { SseHubService } from '#shared/sse-hub'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { isPermission } from '@verluma/authz/actions'
import {
  buildOffsetPage,
  buildCursorPage,
  normalizeSearchKeyword,
  CreateExportJobInputSchema,
  CreateUsersExportInputSchema,
  EXPORT_FILTER_SCHEMAS,
  EXPORT_JOB_READ_PERMISSION,
  EXPORT_JOB_TYPES,
  type CreateExportJobInput,
  type CreateUsersExportInput,
  type ExportJob,
  type ExportFileFormat,
  type ExportJobType,
  type ExportDownloadOutput,
  type ListExportJobsInput,
} from '@verluma/contract'
import { ERROR_CATALOG } from '@verluma/contract/errors'
import { CurrentWideEvent } from '@verluma/runtime'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import { compensateUnregisteredObject } from '../resources/service.ts'
import {
  FULL_USER_EXPORT_VERSION_FIELD,
  PROPOSAL_VERSION_FIELD,
  authorizedExportScope,
  canDownloadExport,
  recordExportScope,
  evaluateExportJobDownload,
  exportAttemptLimit,
  parseExportFilters,
  readUsersListExport,
  recordUsersListExport,
  toExportJob,
} from './logic.ts'
import { prepareSnapshot, publishSnapshot, snapshotConflict } from './queries.ts'
import {
  claimExportJobAtomicRepo,
  completeExportJobWithResourceRepo,
  createExportJobRepo,
  finishFailedExportAttemptRepo,
  approveExportRepo,
  lockExportRepo,
  stopExportRepo,
  recoveryCandidatesRepo,
  noteExportInspectionRepo,
  touchPendingExportRepo,
  cleanupExportSnapshotsRepo,
  findExportJobByIdRepo,
  findExportJobByResourceIdRepo,
  findExportResourcesRepo,
  listExportJobsRepo,
  listA2aExportJobsRepo,
  proposalRowsRepo,
} from './repo.ts'

export const EXPORT_FILE_TASK = 'system.export.generate-file'
export const A2A_EXPORT_FILE_TASK = 'system.export.generate-a2a-file'
export const EXPORT_RECONCILE_TASK = 'system.export.reconcile'

export const EXPORT_FILE_TASK_DESC = defineTaskDescriptor(
  EXPORT_FILE_TASK,
  z.strictObject({
    exportJobId: z.uuid(),
    protocolVersion: z.literal(1),
    outboxEventId: z.uuid().optional(),
  }),
)
export const A2A_EXPORT_FILE_TASK_DESC = defineTaskDescriptor(
  A2A_EXPORT_FILE_TASK,
  EXPORT_FILE_TASK_DESC.inputSchema,
)
export const EXPORT_RECONCILE_TASK_DESC = defineTaskDescriptor(
  EXPORT_RECONCILE_TASK,
  // 巡检任务不读取额外入参，用 JSON 记录 Schema 承载任意附加载荷，避免 `unknown` 破坏 `JsonObject` 约束
  z.record(z.string(), z.json()),
)

const DEFAULT_PENDING_STALE_MS = 60_000

const DEFAULT_RECONCILE_BATCH_LIMIT = 50

function assertExportOwnerAccess(actor: AuthenticatedUser, ownerId: string) {
  if (actor.isSuperAdmin || actor.id === ownerId) {
    return Effect.void
  }
  return appError('DATA_SCOPE_DENIED', { resource: '导出任务' })
}

export const listExportFormats = Effect.fn('exports.formats')(function* () {
  const actor = yield* authorizeAction('export:read')
  const allowed = yield* (yield* AuthzService).evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    [...new Set(Object.values(EXPORT_JOB_READ_PERMISSION))],
  )
  const canExport = EXPORT_JOB_TYPES.some(
    (type) =>
      allowed.includes(EXPORT_JOB_READ_PERMISSION[type]) &&
      exportScope(actor, type).kind !== 'NONE',
  )
  return { formats: canExport ? [...(yield* transferFormats)] : [] }
})

export const listExportJobs = Effect.fn('exports.list')(function* (input: ListExportJobsInput) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listExportJobsRepo(input, {
    actorId: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
  })
  const page = buildOffsetPage({
    items: rows.map(toExportJob),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
  if (input.jobType !== 'users') {
    return page
  }
  return {
    ...page,
    fullUsersApprovalRequired:
      exportScope(actor, 'users').kind === 'ALL' && (yield* requiresApproval('export.users.full')),
  }
})

export const getExportJobById = Effect.fn('exports.getById')(function* (id: string) {
  const actor = yield* CurrentActor
  const row = yield* findExportJobByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  yield* assertExportOwnerAccess(actor, row.ownerId)
  return toExportJob(row)
})

function fullUserExportSelection(filters: CreateUsersExportInput['filters']) {
  return (
    filters.status === undefined &&
    normalizeSearchKeyword(filters.keyword) === undefined &&
    filters.departmentId === undefined
  )
}

export function exportScope(actor: AuthenticatedUser, jobType: ExportJobType) {
  return resolveDataScope(actor, ['export:create', EXPORT_JOB_READ_PERMISSION[jobType]])
}

const persistExportJob = Effect.fnUntraced(function* (input: {
  actor: AuthenticatedUser
  jobType: ExportJobType
  format: ExportFileFormat
  filters: Record<string, unknown> | null
  a2a: boolean
}) {
  // 普通界面、AI 写入、提案和 A2A 统一在创建记录前准入。
  yield* requireTransferAdmission
  yield* requireTransferFormat(input.format)
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const audit = yield* AuditService
  const scope = exportScope(input.actor, input.jobType)
  if (scope.kind === 'NONE') {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '导出任务' })
  }
  const created = yield* createExportJobRepo({
    ownerId: input.actor.id,
    departmentId: input.actor.departmentId,
    jobType: input.jobType,
    format: input.format,
    source: input.a2a ? 'a2a' : 'admin',
    filters: recordExportScope(input.filters, scope),
    policy: yield* transferPolicy(input.jobType),
  })
  const dto = toExportJob(created)
  yield* audit.record('export_job', {
    action: 'export:create',
    resourceId: dto.id,
    afterSnapshot: dto,
  })
  yield* recordWorkflowIntents(
    db,
    hatchet,
    input.a2a ? A2A_EXPORT_FILE_TASK_DESC : EXPORT_FILE_TASK_DESC,
    [{ subjectId: dto.id, dedupeKey: dto.id, input: { exportJobId: dto.id, protocolVersion: 1 } }],
  )
  return dto
})

const lockFullUserExportActor = Effect.fnUntraced(function* (actorId: string) {
  const actor = yield* lockApprovalBusinessActor(actorId, 'export:create')
  const authz = yield* AuthzService
  yield* authz.authorize({
    principal: toAuthzPrincipalSlice(actor),
    action: 'user:read',
    resource: GLOBAL_RESOURCE,
  })
  if (exportScope(actor, 'users').kind !== 'ALL') {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '全量用户导出' })
  }
  return actor
})

const approvalSnapshot = Effect.fnUntraced(function* (id: string, actorId: string) {
  const job = yield* lockExportRepo(id)
  if (
    job.ownerId !== actorId ||
    job.jobType !== 'users' ||
    job.status !== 'pending' ||
    job.stage !== 'approval' ||
    !job.snapshotDigest?.startsWith('v1:') ||
    !job.snapshotExpiresAt ||
    Temporal.Instant.compare(job.snapshotExpiresAt, yield* currentInstant) <= 0
  ) {
    return yield* snapshotConflict()
  }
  yield* lockFullUserExportActor(actorId)
  if (authorizedExportScope(job, { kind: 'ALL' })?.kind !== 'ALL') {
    return yield* snapshotConflict()
  }
  yield* requireTransferFormat(job.format)
  const policy = yield* verifyTransferPolicy('users', job.policy)
  return { job, policy, businessVersion: job.snapshotDigest }
})

export const prepareFullUserExportApproval = Effect.fn('exports.prepareApproval')(
  function* (input: { businessId: string; actorId: string }) {
    const { job, businessVersion } = yield* approvalSnapshot(input.businessId, input.actorId)
    return {
      businessVersion,
      summary: `全量用户导出（${job.rowCount} 行，${job.format}，${job.headers?.join('、')}）`,
      fields: { rowCount: job.rowCount! },
    }
  },
)

export const finishUnapprovedExport = Effect.fn('exports.finishUnapproved')(function* (input: {
  businessId: string
  instanceId: string
  applicantId: string
  businessVersion: string
  result: 'rejected' | 'withdrawn' | 'expired'
}) {
  // 撤回后仍可在快照有效期内重提。迟到的上一轮结果不能结束新一轮申请。
  if (input.result === 'withdrawn') {
    return
  }
  const job = yield* lockExportRepo(input.businessId)
  if (
    job.status !== 'pending' ||
    job.stage !== 'approval' ||
    job.approvalId !== input.instanceId ||
    job.ownerId !== input.applicantId ||
    job.snapshotDigest !== input.businessVersion
  ) {
    return
  }
  yield* stopExportRepo(
    job,
    input.result === 'expired' ? '导出审批已过期' : '导出审批未通过',
    input.result === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_REJECTED',
  )
})

export const executeFullUserExportApproval = Effect.fn('exports.executeApproval')(
  function* (input: {
    businessId: string
    businessVersion: string
    instanceId: string
    applicantId: string
  }) {
    const db = yield* DbService
    const { job, policy, businessVersion } = yield* approvalSnapshot(
      input.businessId,
      input.applicantId,
    )
    if (input.businessVersion !== businessVersion || job.approvalId !== input.instanceId) {
      return yield* snapshotConflict()
    }
    yield* approveExportRepo(
      job.id,
      input.instanceId,
      (yield* currentInstant).add({ milliseconds: policy.timeoutMs }),
    )
    yield* recordWorkflowIntents(db, yield* HatchetService, EXPORT_FILE_TASK_DESC, [
      { subjectId: job.id, dedupeKey: job.id, input: { exportJobId: job.id, protocolVersion: 1 } },
    ])
    yield* (yield* AuditService).record('export_job', {
      action: 'export:create',
      resourceId: job.id,
      afterSnapshot: { approvalInstanceId: input.instanceId, businessVersion },
    })
  },
)

export const cancelExportJob = Effect.fn('exports.cancel')(function* (id: string) {
  const actor = yield* authorizeAction('export:create')
  const db = yield* DbService
  const hatchet = yield* HatchetService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const job = yield* lockExportRepo(id)
      yield* assertExportOwnerAccess(actor, job.ownerId)
      if (job.stage === 'cancelled') {
        return toExportJob(job)
      }
      if (
        job.stage === 'approval' &&
        job.approvalId &&
        !(yield* (yield* ApprovalWithdrawn)(job.approvalId))
      ) {
        return yield* appError(
          'STATE_TRANSITION_CONFLICT',
          { resource: '导出任务', from: '审批已提交', to: '已取消' },
          { message: '已提交审批，请先到审批中心撤回申请，再取消导出任务' },
        )
      }
      const cancelled = yield* stopExportRepo(job, '任务已取消', 'CANCELLED')
      yield* (yield* AuditService).record('export_job', {
        action: 'export:cancel',
        resourceId: id,
        afterSnapshot: toExportJob(cancelled),
      })
      if (job.status === 'running' && job.runId) {
        yield* db.onAfterCommit(
          hatchet
            .cancelRun(job.runId)
            .pipe(
              Effect.flatMap((ok) => (ok ? Effect.void : Effect.logWarning('导出取消通知未确认'))),
            ),
        )
      }
      return toExportJob(cancelled)
    }),
  )
})

export const createExportJob = Effect.fn('exports.create')(function* (
  input: CreateExportJobInput,
  a2aMessageId?: string,
  userListInput?: CreateUsersExportInput,
) {
  const checked = CreateExportJobInputSchema.safeParse(input)
  const list = userListInput && CreateUsersExportInputSchema.safeParse(userListInput)
  if (!checked.success || (list && (!list.success || checked.data.jobType !== 'users'))) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '筛选字段或取值不适用于当前导出类型',
    })
  }
  // 除路由级 export:create 外，按导出类型校验对应读权限。
  const actor = yield* authorizeAction(EXPORT_JOB_READ_PERMISSION[checked.data.jobType])
  const db = yield* DbService
  const selection =
    list?.data.filters ??
    (checked.data.jobType === 'users'
      ? EXPORT_FILTER_SCHEMAS.users.parse(checked.data.filters ?? {})
      : undefined)
  if (selection?.departmentId && !scopeStrategy) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '当前未启用部门筛选' })
  }
  yield* authorizeAction('export:read')
  const filters = list?.data ? recordUsersListExport(list.data) : (checked.data.filters ?? null)
  const create = (a2a: boolean) =>
    Effect.gen(function* () {
      const needsApproval =
        selection !== undefined &&
        fullUserExportSelection(selection) &&
        exportScope(actor, 'users').kind === 'ALL' &&
        (yield* requiresApproval('export.users.full'))
      if (needsApproval) {
        for (const action of ['approval:start', 'approval:read']) {
          if (!isPermission(action)) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: '审批模块未启用，请联系管理员',
            })
          }
          yield* authorizeAction(action)
        }
      }
      return yield* persistExportJob({
        actor,
        jobType: checked.data.jobType,
        format: checked.data.format,
        filters: needsApproval ? { ...filters, [FULL_USER_EXPORT_VERSION_FIELD]: true } : filters,
        a2a,
      })
    })
  // 任务、审计与工作流意图同事务提交。
  if (a2aMessageId === undefined) {
    return yield* db.withTransaction(create(false))
  }

  const idempotency = yield* Effect.serviceOption(IdempotencyService)
  if (Option.isNone(idempotency)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: 'A2A 提交缺少幂等服务' })
  }
  // 幂等记录和业务任务在同一事务提交，响应丢失后用同一 messageId 重放。
  const outcome = yield* db.withTransaction(
    idempotency.value.execute(
      { scope: 'a2a:export-dicts-csv', key: a2aMessageId, payload: input },
      create(true).pipe(Effect.map((body) => ({ status: 200, body }))),
    ),
  )
  return outcome.response.body
})

// 仅服务端写入已确认数据集的摘要，普通导出输入仍按原白名单解析。
export const proposalExports: ProposalExports['Service'] = {
  toolInputs: (allowed) =>
    transferFormats.pipe(
      Effect.map((formats) => {
        const types = EXPORT_JOB_TYPES.filter((type) =>
          allowed.has(EXPORT_JOB_READ_PERMISSION[type]),
        )
        if (
          !formats.length ||
          !types.length ||
          !allowed.has('export:read') ||
          !allowed.has('export:create')
        ) {
          return
        }
        const csv = formats.includes('csv')
        const format = z.enum(formats)
        return {
          csv,
          schema: CreateExportJobInputSchema.safeExtend({
            jobType: z.enum(types),
            format: csv ? format.default('csv') : format,
          }),
        }
      }),
    ),
  requireCsv: requireTransferFormat('csv'),
  accept: Effect.fnUntraced(function* (diff) {
    const actor = yield* CurrentActor
    const job = yield* persistExportJob({
      actor,
      jobType: 'dicts',
      format: 'csv',
      a2a: false,
      filters: {
        status: diff.status,
        ...(diff.keyword ? { keyword: diff.keyword } : {}),
        [PROPOSAL_VERSION_FIELD]: diff.digest,
      },
    })
    return job.id
  }),
  status: Effect.fnUntraced(function* (id) {
    const actor = yield* CurrentActor
    const row = yield* findExportJobByIdRepo(id)
    if (!row) {
      return null
    }
    yield* assertExportOwnerAccess(actor, row.ownerId)
    return row.status
  }),
}

export const createUsersListExportJob = (input: CreateUsersExportInput) =>
  createExportJob({ jobType: 'users', format: input.format }, undefined, input)

export const getA2aExportJob = Effect.fn('exports.getA2a')(function* (id: string) {
  const actor = yield* authorizeAction(EXPORT_JOB_READ_PERMISSION.dicts)
  const job = yield* findExportJobByIdRepo(id)
  if (!job) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  yield* assertExportOwnerAccess(actor, job.ownerId)
  if (
    job.ownerId !== actor.id ||
    job.jobType !== 'dicts' ||
    job.format !== 'csv' ||
    job.source !== 'a2a'
  ) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  return toExportJob(job)
})

export const listA2aExportJobs = Effect.fn('exports.listA2a')(function* (
  input: Parameters<typeof listA2aExportJobsRepo>[1],
  includeArtifacts: boolean,
) {
  const actor = yield* authorizeAction(EXPORT_JOB_READ_PERMISSION.dicts)
  const { rows, total } = yield* listA2aExportJobsRepo(actor.id, input)
  const page = buildCursorPage(rows, input.limit, (job) => ({
    id: job.id,
    sortByVal: job.updatedAt.toString(),
  }))
  const downloads = includeArtifacts
    ? yield* presignExportJobs(
        actor,
        page.items.filter((job) => job.status === 'succeeded' && job.resourceId !== null),
        { skipMissing: true },
      )
    : []
  const downloadsByJob = new Map(downloads.map((download) => [download.jobId, download]))
  const items = page.items.map((row) => ({
    job: toExportJob(row),
    download: downloadsByJob.get(row.id),
  }))
  return { items, nextCursor: page.nextCursor, total }
})

const claimAvailableExport = Effect.fnUntraced(function* (jobId: string, runId: string) {
  const db = yield* DbService
  // 缺件时回滚本次领取，巡检仍可在原截止时间前重新投递同一任务。
  return yield* db.withTransaction(
    claimExportJobAtomicRepo(jobId, runId).pipe(
      Effect.tap((job) => (job ? requireTransferFormat(job.format) : Effect.void)),
    ),
  )
})

export const executeExportJob = Effect.fn('exports.executeJob')(
  (
    input: z.infer<typeof EXPORT_FILE_TASK_DESC.inputSchema>,
    runId: string,
    hasRetryRemaining = false,
  ) =>
    withJobClaim(
      EXPORT_FILE_TASK_DESC.inputSchema.safeParse(input).success
        ? claimAvailableExport(input.exportJobId, runId)
        : Effect.fail(appError('VALIDATION_ERROR')),
      (claimed, run) => runExportJobWithCleanup(claimed, run, hasRetryRemaining),
    ),
)

function exportFailureMessage(error: unknown) {
  if (transferTimedOut(error)) {
    return '文件处理阶段已超时'
  }
  if (isAppErrorLike(error)) {
    if (error.code === 'UNPROCESSABLE_ENTITY') {
      const reason = error.params?.['reason']
      if (
        reason === '表头超过冻结预算' ||
        reason === '导出数据超过冻结预算，请缩小范围' ||
        reason === '字典导出范围已变化，请重新确认'
      ) {
        return reason
      }
    }
    if (error.code === 'STATE_TRANSITION_CONFLICT') {
      return '任务状态、快照或安全预算已变化，请重新提交'
    }
    if (error.status === 401 || error.status === 403) {
      return '用户状态、权限或数据范围已变化，无法继续导出'
    }
  }
  return '导出任务执行失败，请稍后重试或联系管理员'
}

const runExportJobWithCleanup = Effect.fnUntraced(function* (
  claimed: Effect.Success<ReturnType<typeof claimExportJobAtomicRepo>>,
  run: RunAttempt,
  hasRetryRemaining: boolean,
) {
  if (!claimed) {
    return { outcome: 'skipped' as const, rowCount: 0, resourceId: null }
  }

  const db = yield* DbService
  const sseHub = yield* SseHubService
  const authz = yield* AuthzService
  const maybeInbox = yield* Effect.serviceOption(InboxService)
  const maybeAudit = yield* Effect.serviceOption(AuditService)

  const wide = yield* CurrentWideEvent
  wide?.addField('exportStage', claimed.stage)
  wide?.addField('exportAttempt', claimed.attempts)
  wide?.addField(
    'exportAgeMs',
    Math.max(0, (yield* Clock.currentTimeMillis) - claimed.createdAt.epochMilliseconds),
  )
  const deadline =
    claimed.snapshotExpiresAt &&
    claimed.deadlineAt &&
    Temporal.Instant.compare(claimed.snapshotExpiresAt, claimed.deadlineAt) < 0
      ? claimed.snapshotExpiresAt
      : claimed.deadlineAt
  const runResult = yield* runTransferStage(
    run,
    deadline,
    Effect.gen(function* () {
      yield* requireTransferFormat(claimed.format)
      const policy = yield* verifyTransferPolicy(claimed.jobType, claimed.policy)
      const authorize = Effect.fnUntraced(function* () {
        const principal = yield* lockApprovalBusinessActor(claimed.ownerId, 'export:create')
        yield* authz.authorize({
          principal: toAuthzPrincipalSlice(principal),
          action: EXPORT_JOB_READ_PERMISSION[claimed.jobType],
          resource: GLOBAL_RESOURCE,
        })
        const scope = authorizedExportScope(claimed, exportScope(principal, claimed.jobType))
        if (!scope) {
          return yield* appError('DATA_SCOPE_DENIED', { resource: '导出快照' })
        }
        const selection = readUsersListExport(claimed.filters, claimed.format)
        if (
          selection &&
          (!selection.success ||
            claimed.jobType !== 'users' ||
            (selection.data.filters.departmentId && !scopeStrategy))
        ) {
          return yield* snapshotConflict()
        }
        const parsed = selection
          ? { kind: 'users' as const, filter: selection.data.filters }
          : parseExportFilters(claimed.jobType, claimed.filters)
        const full =
          parsed.kind === 'users' && fullUserExportSelection(parsed.filter) && scope.kind === 'ALL'
        const needsApproval =
          claimed.filters?.[FULL_USER_EXPORT_VERSION_FIELD] === true ||
          (full && (yield* requiresApproval('export.users.full')))
        if ((claimed.approvalId || needsApproval) && !full) {
          return yield* snapshotConflict()
        }
        return { scope, parsed, columns: selection?.data.columns, needsApproval }
      })
      const snapshot = yield* db.withTransaction(
        Effect.gen(function* () {
          const { scope, parsed, columns, needsApproval } = yield* authorize()
          if (claimed.stage === 'publish') {
            if (needsApproval && !claimed.approvalId) {
              return yield* snapshotConflict()
            }
            return claimed
          }
          const approved = claimed.filters?.[PROPOSAL_VERSION_FIELD]
          if (
            approved !== undefined &&
            (parsed.kind !== 'dicts' || digest(yield* proposalRowsRepo(parsed.filter)) !== approved)
          ) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: '字典导出范围已变化，请重新确认',
            })
          }
          return yield* prepareSnapshot(claimed, policy, parsed, scope, columns, needsApproval)
        }),
        { isolationLevel: 'repeatable read' },
      )
      const rowCount = snapshot.rowCount!
      wide?.addField('exportRows', rowCount)
      if (snapshot.stage === 'approval') {
        return { outcome: 'approval' as const, rowCount, resourceId: null }
      }
      const extension = claimed.format
      const mimeType = spreadsheetFormats[extension].mimeType
      const filename = `${claimed.jobType}-export-${claimed.id.slice(0, 8)}.${extension}`

      const objectKey = claimed.objectKey
      const resourceId = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const uploadExit = yield* Effect.exit(
            restore(publishSnapshot(snapshot, policy, objectKey)),
          )
          if (Exit.isFailure(uploadExit)) {
            yield* compensateUnregisteredObject(objectKey)
            return yield* Effect.failCause(uploadExit.cause)
          }
          const { checksumSha256, sizeBytes } = uploadExit.value
          wide?.addField('exportBytes', sizeBytes)
          // 保证事务结果确定后再开放中断，避免在提交后误删已经登记的对象。
          const completeExit = yield* Effect.exit(
            db.withTransaction(
              Effect.gen(function* () {
                const current = yield* lockExportRepo(claimed.id)
                if (
                  current.attemptId !== claimed.attemptId ||
                  current.status !== 'running' ||
                  current.snapshotDigest !== snapshot.snapshotDigest
                ) {
                  return yield* snapshotConflict()
                }
                const { scope, needsApproval } = yield* authorize()
                if (
                  !canDownloadExport(snapshot, scope) ||
                  (needsApproval && !snapshot.approvalId)
                ) {
                  return yield* snapshotConflict()
                }
                yield* verifyTransferPolicy(current.jobType, current.policy)
                const resourceId = yield* completeExportJobWithResourceRepo({
                  jobId: claimed.id,
                  ownerId: claimed.ownerId,
                  departmentId: claimed.departmentId,
                  objectKey,
                  attemptId: claimed.attemptId,
                  filters: snapshot.filters!,
                  filename,
                  mimeType,
                  sizeBytes,
                  checksumSha256,
                  etag: uploadExit.value.etag,
                  versionId: uploadExit.value.versionId ?? null,
                  rowCount,
                })
                if (Option.isSome(maybeAudit)) {
                  // Worker 无 HTTP 请求上下文时 AuditService 仍可落库，快照显式记录导出者与文件指纹
                  yield* maybeAudit.value.record('export_job', {
                    action: 'export:complete',
                    resourceId: claimed.id,
                    afterSnapshot: {
                      jobId: claimed.id,
                      ownerId: claimed.ownerId,
                      jobType: claimed.jobType,
                      format: claimed.format,
                      resourceId,
                      checksumSha256,
                      rowCount,
                    },
                  })
                }
                if (Option.isSome(maybeInbox)) {
                  yield* maybeInbox.value.deliver({
                    recipientId: claimed.ownerId,
                    category: 'export',
                    title: '异步导出已完成',
                    content: `导出文件 ${filename} 已生成（共 ${rowCount} 条记录），可前往导出中心下载。`,
                    actionUrl: `/system/exports?tab=exports&id=${claimed.id}`,
                    meta: {
                      jobId: claimed.id,
                      jobType: claimed.jobType,
                      status: 'succeeded',
                      resourceId,
                      filename,
                      rowCount,
                    },
                  })
                }
                return resourceId
              }),
            ),
          )
          if (Exit.isFailure(completeExit)) {
            // COMMIT 可能已生效但确认丢失。重新加锁，无法排除已发布时留给巡检。
            const unregistered = yield* db
              .withTransaction(
                Effect.gen(function* () {
                  const current = yield* lockExportRepo(claimed.id)
                  return (
                    current.attemptId !== claimed.attemptId ||
                    (current.status !== 'succeeded' && !current.resourceId)
                  )
                }),
              )
              .pipe(
                Effect.catchCause(() =>
                  Effect.logWarning('导出登记结果暂时无法核实，保留暂存文件', {
                    jobId: claimed.id,
                  }).pipe(Effect.as(false)),
                ),
              )
            if (unregistered) {
              yield* compensateUnregisteredObject(objectKey)
            }
            return yield* Effect.failCause(completeExit.cause)
          }
          return completeExit.value
        }),
      )

      // 实时通过 SSE 通知发起用户下载导出结果
      yield* sseHub.publish(claimed.ownerId, {
        event: 'export.completed',
        data: {
          jobId: claimed.id,
          jobType: claimed.jobType,
          resourceId,
          filename,
          rowCount,
        },
      })

      return {
        outcome: 'succeeded' as const,
        rowCount,
        resourceId,
      }
    }),
  )

  if (Exit.isSuccess(runResult)) {
    return runResult.value
  }

  // 存储、数据库和引擎错误可能携带路径、行内容或凭据。只持久化安全文案，
  // 同一条分类结果同时约束业务状态和调度器，避免终态任务被再次投递。
  const failure = Cause.squash(runResult.cause)
  const interrupted = Cause.hasInterrupts(runResult.cause)
  const code = isAppErrorLike(failure) ? failure.code : 'INTERNAL_SERVER_ERROR'
  const errorCode = transferTimedOut(failure)
    ? 'DEADLINE_EXCEEDED'
    : interrupted
      ? 'INTERRUPTED'
      : code
  wide?.addField('exportErrorCode', errorCode)
  const safeErrorMessage = exportFailureMessage(failure)
  const sanitized = (retry: boolean) =>
    new AppError({
      code,
      status: ERROR_CATALOG[code].status,
      message: safeErrorMessage,
      ...(retry ? {} : { retryable: false as const }),
    })
  if (
    hasRetryRemaining &&
    claimed.attempts < exportAttemptLimit(claimed) &&
    claimed.deadlineAt &&
    claimed.deadlineAt.epochMilliseconds > (yield* Clock.currentTimeMillis) &&
    isAppErrorLike(failure) &&
    isRetryableTaskFailure(failure) &&
    !interrupted &&
    (yield* transferFormats).includes(claimed.format)
  ) {
    const pending = yield* finishFailedExportAttemptRepo(claimed.id, claimed.attemptId, {
      status: 'pending',
      errorCode,
    })
    return yield* sanitized(pending)
  }
  const terminal = interrupted ? Effect.failCause(runResult.cause) : Effect.fail(sanitized(false))
  // 领取和失败回写共用中断掩码，只有实际结束本次尝试的 Worker 才发送失败通知。
  const transitioned = yield* finishFailedExportAttemptRepo(claimed.id, claimed.attemptId, {
    status: 'failed',
    errorCode,
    errorMessage: safeErrorMessage,
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning('导出失败状态回写失败，交给任务巡检', { code: error.code }).pipe(
        Effect.as(false),
      ),
    ),
  )
  if (!transitioned) {
    return yield* terminal
  }
  if (Option.isSome(maybeInbox)) {
    yield* (
      maybeInbox.value
        .deliver({
          recipientId: claimed.ownerId,
          category: 'export',
          title: '异步导出失败',
          content: `导出任务（${claimed.jobType}）执行失败：${safeErrorMessage}`,
          actionUrl: `/system/exports?tab=exports&id=${claimed.id}`,
          meta: {
            jobId: claimed.id,
            jobType: claimed.jobType,
            status: 'failed',
          },
        })
        // 忽略原因：站内信投递失败不能覆盖导出错误。
        .pipe(Effect.ignore)
    )
  }
  yield* (
    sseHub
      .publish(claimed.ownerId, {
        event: 'export.failed',
        data: { jobId: claimed.id, jobType: claimed.jobType },
      })
      // 忽略原因：推送失败不能覆盖导出错误。
      .pipe(Effect.ignore)
  )

  return yield* terminal
})

export const reconcileStaleExportJobs = Effect.fn('exports.reconcileStale')(function* (options?: {
  pendingStaleMs?: number
  limit?: number
}) {
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const now = yield* currentInstant
  const before = now.subtract({
    milliseconds: options?.pendingStaleMs ?? DEFAULT_PENDING_STALE_MS,
  })
  const jobs = yield* recoveryCandidatesRepo(
    before,
    now,
    options?.limit ?? DEFAULT_RECONCILE_BATCH_LIMIT,
    [EXPORT_FILE_TASK, A2A_EXPORT_FILE_TASK],
  )
  let failedStuckCount = 0,
    redispatchedCount = 0
  for (const candidate of jobs) {
    if (candidate.status === 'running') {
      const state = candidate.runId ? yield* hatchet.runState(candidate.runId) : 'unknown'
      if (state === 'unknown') {
        yield* Effect.logWarning('无法核对导出调度状态，暂停接管', { jobId: candidate.id })
      }
      if (state !== 'finished') {
        if (
          state === 'active' &&
          candidate.deadlineAt &&
          candidate.runId &&
          Temporal.Instant.compare(candidate.deadlineAt, now) <= 0
        ) {
          yield* hatchet.cancelRun(candidate.runId)
        }
        yield* noteExportInspectionRepo(candidate, now)
        continue
      }
    }
    yield* db.withTransaction(
      Effect.gen(function* () {
        const job = yield* lockExportRepo(candidate.id)
        if (
          Temporal.Instant.compare(job.updatedAt, candidate.updatedAt) !== 0 ||
          job.attemptId !== candidate.attemptId ||
          job.status !== candidate.status ||
          job.stage !== candidate.stage
        ) {
          return
        }
        const exhausted = job.attempts >= exportAttemptLimit(job)
        if (
          !job.deadlineAt ||
          Temporal.Instant.compare(now, job.deadlineAt) >= 0 ||
          exhausted ||
          (yield* Effect.result(verifyTransferPolicy(job.jobType, job.policy)))._tag === 'Failure'
        ) {
          yield* stopExportRepo(
            job,
            job.stage === 'approval'
              ? '审批快照已过期或失效，请重新申请'
              : '执行已超时或需要重新验证',
            !job.deadlineAt || Temporal.Instant.compare(now, job.deadlineAt) >= 0
              ? job.stage === 'approval'
                ? 'APPROVAL_EXPIRED'
                : 'DEADLINE_EXCEEDED'
              : exhausted
                ? 'ATTEMPTS_EXHAUSTED'
                : 'POLICY_CHANGED',
          )
          failedStuckCount++
          return
        }
        if (!(yield* transferFormats).includes(job.format)) {
          yield* noteExportInspectionRepo(job, now)
          return
        }
        if (job.status === 'running' && job.attemptId) {
          yield* finishFailedExportAttemptRepo(job.id, job.attemptId, {
            status: 'pending',
            errorCode: 'RUN_ENDED',
          })
        }
        const enqueued = yield* recordWorkflowIntents(
          db,
          hatchet,
          job.source === 'a2a' ? A2A_EXPORT_FILE_TASK_DESC : EXPORT_FILE_TASK_DESC,
          [
            {
              subjectId: job.id,
              dedupeKey: job.id,
              input: { exportJobId: job.id, protocolVersion: 1 },
            },
          ],
        )
        if (enqueued.length && job.status === 'pending') {
          yield* touchPendingExportRepo(job, now)
        }
        redispatchedCount += enqueued.length
      }),
    )
  }
  const cleaned = yield* cleanupExportSnapshotsRepo(now)
  if (!jobs.length && !cleaned) {
    const wide = yield* CurrentWideEvent
    wide?.addField('jobIdle', true)
  }
  return { failedStuckCount, redispatchedCount }
})

type DownloadJob = Pick<
  ExportJob,
  'id' | 'ownerId' | 'status' | 'resourceId' | 'jobType' | 'filters'
>

/** 单次签发请求内批量取文件、回源复核权限，逐文件校验生成时的数据范围。 */
const presignExportJobs = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  jobs: readonly DownloadJob[],
  options?: { readonly skipMissing: boolean },
) {
  if (jobs.length === 0) {
    return []
  }

  const ready = []
  for (const job of jobs) {
    yield* assertExportOwnerAccess(actor, job.ownerId)
    const resourceId = yield* match(evaluateExportJobDownload(job))
      .with({ kind: 'ready' }, ({ resourceId: id }) => Effect.succeed(id))
      .with({ kind: 'not_ready' }, ({ from, to }) =>
        appError('STATE_TRANSITION_CONFLICT', { resource: '导出任务', from, to }),
      )
      .exhaustive()
    ready.push({ job, resourceId })
  }

  const resources = yield* findExportResourcesRepo(ready.map(({ resourceId }) => resourceId))
  const byId = new Map(resources.map((resource) => [resource.id, resource]))
  const files = []
  for (const { job, resourceId } of ready) {
    const resource = byId.get(resourceId)
    if (!resource || resource.ownerId !== job.ownerId) {
      if (options?.skipMissing) {
        continue
      }
      return yield* appError('NOT_FOUND', { resource: '导出文件资源' })
    }
    files.push({ job, resource })
  }

  const principal = yield* reauthorizeActor(actor.id, 'export:read')
  const authz = yield* AuthzService
  const cedarPrincipal = toAuthzPrincipalSlice(principal)
  const actions = new Set(jobs.map((job) => EXPORT_JOB_READ_PERMISSION[job.jobType]))
  for (const action of actions) {
    yield* authz.authorize({ principal: cedarPrincipal, action, resource: GLOBAL_RESOURCE })
  }
  for (const { job } of files) {
    yield* assertExportOwnerAccess(principal, job.ownerId)
    // export:read 只控制任务访问，文件内容沿用生成时的操作组合。
    if (!canDownloadExport(job, exportScope(principal, job.jobType))) {
      return yield* appError('DATA_SCOPE_DENIED', { resource: '导出文件' })
    }
  }
  yield* authz.authorize({
    principal: cedarPrincipal,
    action: 'export:create',
    resource: GLOBAL_RESOURCE,
  })

  const storage = yield* StorageService
  return yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* ({ job, resource }) {
      yield* verifyStoredArtifact(resource)
      const signed = yield* storage.presignDownload({
        objectKey: resource.objectKey,
        filename: resource.originalName,
        disposition: 'attachment',
        ...(resource.versionId ? { versionId: resource.versionId } : {}),
      })
      return {
        jobId: job.id,
        resourceId: resource.id,
        filename: resource.originalName,
        downloadUrl: signed.downloadUrl,
        expiresAt: signed.expiresAt,
      } satisfies ExportDownloadOutput
    }),
    { concurrency: 5 },
  )
})

export const presignExportDownload = Effect.fn('exports.presignDownload')(function* (
  jobId: string,
) {
  const job = yield* findExportJobByIdRepo(jobId)
  if (!job) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  const [download] = yield* presignExportJobs(yield* CurrentActor, [job])
  return download!
})

export const presignExportResourceDownload = Effect.fn('exports.presignResourceDownload')(
  function* (resourceId: string) {
    const job = yield* findExportJobByResourceIdRepo(resourceId)
    if (!job) {
      return yield* appError('NOT_FOUND', { resource: '导出文件资源' })
    }
    const [download] = yield* presignExportJobs(yield* CurrentActor, [job])
    return download!
  },
)
