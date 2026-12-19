import { createHash } from 'node:crypto'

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
import { buildStyledXlsx } from '#infra/spreadsheet'
import { StorageService, createStorageObjectKey } from '#infra/storage.layer'
import { lockApprovalBusinessActor, requiresApproval } from '#shared/approval-bindings'
import type { ProposalExports } from '#shared/controlled-export'
import { buildUtf8BomCsv } from '#shared/csv'
import { authorizeAction, toAuthzPrincipalSlice, type AuthenticatedUser } from '#shared/data-scope'
import { appError, isAppErrorLike } from '#shared/errors'
import { withJobClaim, type RunAttempt } from '#shared/job-attempt'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { digest } from '#shared/proposal-digest'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  EXPORT_DATASET_LIMIT,
  buildOffsetPage,
  buildCursorPage,
  normalizeSearchKeyword,
  type CreateExportJobInput,
  type CreateUsersExportInput,
  type ExportJob,
  type ExportFileFormat,
  type ExportJobType,
  type ExportDownloadOutput,
  type ListExportJobsInput,
} from '@verluma/contract'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import { compensateUnregisteredObject } from '../resources/service.ts'
import {
  EXPORT_JOB_READ_PERMISSION,
  FULL_USER_EXPORT_VERSION_FIELD,
  PROPOSAL_VERSION_FIELD,
  canDownloadExport,
  recordExportScope,
  evaluateExportJobDownload,
  formatExportDataset,
  parseExportFilters,
  readUsersListExport,
  recordUsersListExport,
  toExportJob,
} from './logic.ts'
import {
  claimExportJobAtomicRepo,
  completeExportJobWithResourceRepo,
  createExportJobRepo,
  finishFailedExportAttemptRepo,
  failStuckRunningExportJobsRepo,
  findExportJobByIdRepo,
  findExportJobByResourceIdRepo,
  findExportResourcesRepo,
  findStalePendingExportJobsRepo,
  listExportJobsRepo,
  listA2aExportJobsRepo,
  getFullUserExportSnapshotRepo,
  loadExportDatasetRepo,
} from './repo.ts'

export const EXPORT_GENERATE_CSV_TASK = 'system.export.generate-csv'
export const A2A_EXPORT_GENERATE_CSV_TASK = 'system.export.generate-a2a-csv'
export const EXPORT_RECONCILE_TASK = 'system.export.reconcile'

export const EXPORT_GENERATE_CSV_TASK_DESC = defineTaskDescriptor(
  EXPORT_GENERATE_CSV_TASK,
  z.object({ exportJobId: z.string().min(1), outboxEventId: z.uuid().optional() }),
)
export const A2A_EXPORT_GENERATE_CSV_TASK_DESC = defineTaskDescriptor(
  A2A_EXPORT_GENERATE_CSV_TASK,
  EXPORT_GENERATE_CSV_TASK_DESC.inputSchema,
)
export const EXPORT_RECONCILE_TASK_DESC = defineTaskDescriptor(
  EXPORT_RECONCILE_TASK,
  // 巡检任务不读取额外入参，用 JSON 记录 Schema 承载任意附加载荷，避免 `unknown` 破坏 `JsonObject` 约束
  z.record(z.string(), z.json()),
)

const DEFAULT_PENDING_STALE_MS = 60_000
const DEFAULT_RUNNING_STUCK_MS = 10 * 60_000
const DEFAULT_RECONCILE_BATCH_LIMIT = 50

const CSV_MIME_TYPE = 'text/csv'
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function assertExportOwnerAccess(actor: AuthenticatedUser, ownerId: string) {
  if (actor.isSuperAdmin || actor.id === ownerId) {
    return Effect.void
  }
  return appError('DATA_SCOPE_DENIED', { resource: '导出任务' })
}

export const listExportJobs = Effect.fn('exports.list')(function* (input: ListExportJobsInput) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listExportJobsRepo(input, {
    actorId: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
  })
  return buildOffsetPage({
    items: rows.map(toExportJob),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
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

function fullUserExportSelection(filters: {
  status?: string | undefined
  keyword?: string | undefined
  departmentId?: string | undefined
}) {
  return (
    filters.status === undefined &&
    normalizeSearchKeyword(filters.keyword) === undefined &&
    filters.departmentId === undefined
  )
}

const persistExportJob = Effect.fnUntraced(function* (input: {
  actor: AuthenticatedUser
  jobType: ExportJobType
  format: ExportFileFormat
  filters: Record<string, unknown> | null
  a2a: boolean
  approvalInstanceId?: string
}) {
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const audit = yield* AuditService
  const created = yield* createExportJobRepo({
    ownerId: input.actor.id,
    departmentId: input.actor.departmentId,
    jobType: input.jobType,
    format: input.format,
    source: input.a2a ? 'a2a' : 'admin',
    filters: input.filters,
  })
  const dto = toExportJob(created)
  yield* audit.record('export_job', {
    action: 'export:create',
    resourceId: dto.id,
    afterSnapshot: input.approvalInstanceId
      ? { ...dto, approvalInstanceId: input.approvalInstanceId }
      : dto,
  })
  yield* recordWorkflowIntents(
    db,
    hatchet,
    input.a2a ? A2A_EXPORT_GENERATE_CSV_TASK_DESC : EXPORT_GENERATE_CSV_TASK_DESC,
    [{ subjectId: dto.id, dedupeKey: dto.id, input: { exportJobId: dto.id } }],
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
  if (resolveDataScope(actor).kind !== 'ALL') {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '全量用户导出' })
  }
  return actor
})

const fullUserExportSnapshot = Effect.fnUntraced(function* (businessId: string, actorId: string) {
  if (businessId !== actorId) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '全量用户导出审批需要使用本人用户 ID',
    })
  }
  const actor = yield* lockFullUserExportActor(actorId)
  const snapshot = yield* getFullUserExportSnapshotRepo()
  if (snapshot.rowCount > EXPORT_DATASET_LIMIT) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `全量用户导出超过 ${EXPORT_DATASET_LIMIT} 行，请缩小筛选范围`,
    })
  }
  return { actor, ...snapshot }
})

export const prepareFullUserExportApproval = Effect.fn('exports.prepareApproval')(
  function* (input: { businessId: string; actorId: string }) {
    const snapshot = yield* fullUserExportSnapshot(input.businessId, input.actorId)
    return {
      businessVersion: snapshot.businessVersion,
      summary: `全量用户导出（${snapshot.rowCount} 行）`,
      fields: { rowCount: snapshot.rowCount },
    }
  },
)

export const executeFullUserExportApproval = Effect.fn('exports.executeApproval')(
  function* (input: {
    businessId: string
    businessVersion: string
    instanceId: string
    applicantId: string
  }) {
    const snapshot = yield* fullUserExportSnapshot(input.businessId, input.applicantId)
    if (snapshot.businessVersion !== input.businessVersion) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导出数据已变更，请重新发起审批' })
    }
    yield* persistExportJob({
      actor: snapshot.actor,
      jobType: 'users',
      format: 'csv',
      filters: { [FULL_USER_EXPORT_VERSION_FIELD]: input.businessVersion },
      a2a: false,
      approvalInstanceId: input.instanceId,
    })
  },
)

export const createExportJob = Effect.fn('exports.create')(function* (
  input: CreateExportJobInput,
  a2aMessageId?: string,
  userListInput?: CreateUsersExportInput,
) {
  // 除路由级 export:create 外，按导出类型校验对应读权限。
  const actor = yield* authorizeAction(EXPORT_JOB_READ_PERMISSION[input.jobType])
  const db = yield* DbService
  if (userListInput?.filters.departmentId && !scopeStrategy) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '当前未启用部门筛选' })
  }
  const parsed = parseExportFilters(input.jobType, input.filters ?? null)

  const filters = userListInput
    ? recordUsersListExport(userListInput)
    : input.filters === undefined
      ? null
      : parsed.filter
  const create = (a2a: boolean) =>
    Effect.gen(function* () {
      if (
        parsed.kind === 'users' &&
        fullUserExportSelection(userListInput?.filters ?? parsed.filter) &&
        resolveDataScope(actor).kind === 'ALL' &&
        (yield* requiresApproval('export.users.full'))
      ) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: '请到审批中心提交全量用户导出审批，业务对象填写本人用户 ID',
        })
      }
      return yield* persistExportJob({
        actor,
        jobType: input.jobType,
        format: input.format,
        filters,
        a2a,
      })
    })
  // 任务、审计与工作流意图同事务提交。
  if (a2aMessageId === undefined) {
    return yield* db.withTransaction(create(false))
  }

  yield* authorizeAction('export:read')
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

/**
 * Hatchet Worker 执行异步 CSV 导出一条龙：
 * 1. 条件原子抢占 `pending -> running`；
 * 2. 复核触发者当前账号状态、目标业务读权限与行级 DataScope（严禁导出超范围数据），并按 `filters` 白名单过滤；
 * 3. 通过 `StorageService.putObject` 写入私有桶 `exports/` 前缀 → 原子登记 `resources` 并置 `succeeded`（DB 失败时补偿删对象）；
 * 4. 通过 `SseHubService` 向任务发起人推送 `export.completed` 实时通知。
 */
export const executeExportCsvJob = Effect.fn('exports.executeCsvJob')(
  (exportJobId: string, hasRetryRemaining = false) =>
    withJobClaim(claimExportJobAtomicRepo(exportJobId), (claimed, run) =>
      runExportJobWithCleanup(claimed, run, hasRetryRemaining),
    ),
)

const runExportJobWithCleanup = Effect.fnUntraced(function* (
  claimed: Effect.Success<ReturnType<typeof claimExportJobAtomicRepo>>,
  run: RunAttempt,
  hasRetryRemaining: boolean,
) {
  if (!claimed) {
    return { outcome: 'skipped' as const, rowCount: 0, resourceId: null }
  }

  const db = yield* DbService
  const storage = yield* StorageService
  const sseHub = yield* SseHubService
  const authz = yield* AuthzService
  const maybeInbox = yield* Effect.serviceOption(InboxService)
  const maybeAudit = yield* Effect.serviceOption(AuditService)

  const runResult = yield* run(
    Effect.gen(function* () {
      const approvalVersion = claimed.filters?.[FULL_USER_EXPORT_VERSION_FIELD]
      const authorizeAndLoadDataset = Effect.gen(function* () {
        const principal =
          approvalVersion === undefined
            ? yield* loadPrincipalFromDb(claimed.ownerId, true)
            : yield* lockFullUserExportActor(claimed.ownerId)
        if (!principal) {
          return yield* appError('UNAUTHORIZED', undefined, {
            why: '导出任务发起人不存在，终止导出',
          })
        }
        if (principal.isDisabled) {
          return yield* appError('ACCOUNT_DISABLED', undefined, {
            why: '导出任务发起人已被停用，终止导出',
          })
        }

        const cedarPrincipal = toAuthzPrincipalSlice(principal)
        yield* authz.authorize({
          principal: cedarPrincipal,
          action: 'export:create',
          resource: GLOBAL_RESOURCE,
        })
        const requiredReadPerm = EXPORT_JOB_READ_PERMISSION[claimed.jobType]
        yield* authz.authorize({
          principal: cedarPrincipal,
          action: requiredReadPerm,
          resource: GLOBAL_RESOURCE,
        })

        const scopePlan = resolveDataScope(principal)
        const userList = readUsersListExport(claimed.filters, claimed.format)
        if (
          userList &&
          (!userList.success ||
            claimed.jobType !== 'users' ||
            (userList.data.filters.departmentId && !scopeStrategy))
        ) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: '用户导出任务的筛选或字段无效',
          })
        }
        const parsedFilter = userList
          ? { kind: 'users' as const, filter: userList.data.filters }
          : parseExportFilters(claimed.jobType, claimed.filters)
        const isFullUserExport =
          parsedFilter.kind === 'users' &&
          fullUserExportSelection(parsedFilter.filter) &&
          scopePlan.kind === 'ALL'
        if (approvalVersion !== undefined && (!isFullUserExport || principal.mustChangePassword)) {
          return yield* appError('DATA_SCOPE_DENIED', { resource: '全量用户导出' })
        }
        if (
          isFullUserExport &&
          approvalVersion === undefined &&
          (yield* requiresApproval('export.users.full'))
        ) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '全量用户导出缺少审批' })
        }
        const dataset = yield* loadExportDatasetRepo(
          parsedFilter,
          scopePlan,
          approvalVersion !== undefined,
        )
        if (
          approvalVersion !== undefined &&
          (dataset.kind !== 'users' || dataset.businessVersion !== approvalVersion)
        ) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: '导出数据已变更，请重新发起审批',
          })
        }
        const approved = claimed.filters?.[PROPOSAL_VERSION_FIELD]
        if (
          approved !== undefined &&
          (dataset.kind !== 'dicts' || digest(dataset.rows) !== approved)
        ) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: '字典导出范围已变化，请重新确认',
          })
        }
        if (dataset.rows.length > EXPORT_DATASET_LIMIT) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: `导出结果超过 ${EXPORT_DATASET_LIMIT} 行，请缩小筛选范围后重新发起`,
          })
        }
        return { dataset, userList, scopePlan }
      })
      const { dataset, userList, scopePlan } =
        approvalVersion === undefined
          ? yield* authorizeAndLoadDataset
          : yield* db.withTransaction(authorizeAndLoadDataset)
      const { headers, rows } = formatExportDataset(dataset, userList?.data.columns)
      const { buffer, mimeType, extension } = yield* match(claimed.format)
        .with('csv', () =>
          Effect.succeed({
            buffer: buildUtf8BomCsv(headers, rows),
            mimeType: CSV_MIME_TYPE,
            extension: 'csv' as const,
          }),
        )
        .with('xlsx', () =>
          Effect.tryPromise({
            try: () =>
              buildStyledXlsx({
                sheetName: claimed.jobType,
                headers,
                rows,
              }),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: '生成 XLSX 导出文件失败',
              }),
          }).pipe(
            Effect.map((xlsxBuffer) => ({
              buffer: xlsxBuffer,
              mimeType: XLSX_MIME_TYPE,
              extension: 'xlsx' as const,
            })),
          ),
        )
        .exhaustive()
      const checksumSha256 = createHash('sha256').update(buffer).digest('hex')
      const filename = `${claimed.jobType}-export-${claimed.id.slice(0, 8)}.${extension}`

      const objectKey = yield* createStorageObjectKey('exports/scoped')
      const resourceId = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const uploadExit = yield* Effect.exit(
            restore(storage.putObject({ objectKey, mimeType, body: buffer })),
          )
          if (Exit.isFailure(uploadExit)) {
            yield* compensateUnregisteredObject(objectKey)
            return yield* Effect.failCause(uploadExit.cause)
          }
          // 保证事务结果确定后再开放中断，避免在提交后误删已经登记的对象。
          const completeExit = yield* Effect.exit(
            db.withTransaction(
              Effect.gen(function* () {
                const resourceId = yield* completeExportJobWithResourceRepo({
                  jobId: claimed.id,
                  ownerId: claimed.ownerId,
                  departmentId: claimed.departmentId,
                  objectKey,
                  claimedAt: claimed.updatedAt,
                  filters: recordExportScope(claimed.filters, scopePlan),
                  filename,
                  mimeType,
                  sizeBytes: buffer.byteLength,
                  checksumSha256,
                  etag: uploadExit.value.etag,
                  versionId: uploadExit.value.versionId ?? null,
                  rowCount: rows.length,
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
                      rowCount: rows.length,
                    },
                  })
                }
                if (Option.isSome(maybeInbox)) {
                  yield* maybeInbox.value.deliver({
                    recipientId: claimed.ownerId,
                    category: 'export',
                    title: '异步导出已完成',
                    content: `导出文件 ${filename} 已生成（共 ${rows.length} 条记录），可前往导出中心下载。`,
                    actionUrl: '/system/exports',
                    meta: {
                      jobId: claimed.id,
                      jobType: claimed.jobType,
                      status: 'succeeded',
                      resourceId,
                      filename,
                      rowCount: rows.length,
                    },
                  })
                }
                return resourceId
              }),
            ),
          )
          if (Exit.isFailure(completeExit)) {
            yield* compensateUnregisteredObject(objectKey)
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
          rowCount: rows.length,
        },
      })

      return {
        outcome: 'succeeded' as const,
        rowCount: rows.length,
        resourceId,
      }
    }),
  )

  if (Exit.isSuccess(runResult)) {
    return runResult.value
  }

  // 脱敏失败摘要：仅预期 AppError 落库业务提示语，内部堆栈/连接信息绝不透传给前端
  const failure = Cause.squash(runResult.cause)
  if (
    hasRetryRemaining &&
    isRetryableTaskFailure(failure) &&
    !Cause.hasInterruptsOnly(runResult.cause)
  ) {
    yield* finishFailedExportAttemptRepo(claimed.id, claimed.updatedAt, { status: 'pending' })
    return yield* Effect.failCause(runResult.cause)
  }
  const safeErrorMessage = isAppErrorLike(failure)
    ? failure.message
    : '导出任务执行失败，请稍后重试或联系管理员'
  // 领取和失败回写共用中断掩码，只有实际结束本次尝试的 Worker 才发送失败通知。
  const transitioned = yield* finishFailedExportAttemptRepo(claimed.id, claimed.updatedAt, {
    status: 'failed',
    errorMessage: safeErrorMessage,
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning('导出失败状态回写失败，交给任务巡检', { code: error.code }).pipe(
        Effect.as(false),
      ),
    ),
  )
  if (!transitioned) {
    return yield* Effect.failCause(runResult.cause)
  }
  if (Option.isSome(maybeInbox)) {
    yield* (
      maybeInbox.value
        .deliver({
          recipientId: claimed.ownerId,
          category: 'export',
          title: '异步导出失败',
          content: `导出任务（${claimed.jobType}）执行失败：${safeErrorMessage}`,
          actionUrl: '/system/exports',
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

  return yield* Effect.failCause(runResult.cause)
})

/**
 * 异步导出任务定时巡检兜底（对齐 `webhook.reconcile` 范式）：
 * - 重新派发超过阈值仍处于 `pending` 的任务（已投递但长期未被执行）；
 * - 将长时间卡死在 `running` 的任务原子置为 `failed`，避免永久卡死。
 */
export const reconcileStaleExportJobs = Effect.fn('exports.reconcileStale')(function* (options?: {
  readonly pendingStaleMs?: number
  readonly runningStuckMs?: number
  readonly limit?: number
}) {
  const hatchet = yield* HatchetService
  const nowMs = yield* Clock.currentTimeMillis
  const limit = options?.limit ?? DEFAULT_RECONCILE_BATCH_LIMIT
  const pendingStaleBefore = Temporal.Instant.fromEpochMilliseconds(
    nowMs - (options?.pendingStaleMs ?? DEFAULT_PENDING_STALE_MS),
  )
  const runningStuckBefore = Temporal.Instant.fromEpochMilliseconds(
    nowMs - (options?.runningStuckMs ?? DEFAULT_RUNNING_STUCK_MS),
  )

  const stalePending = yield* findStalePendingExportJobsRepo(pendingStaleBefore, limit, [
    EXPORT_GENERATE_CSV_TASK,
    A2A_EXPORT_GENERATE_CSV_TASK,
  ])
  const db = yield* DbService
  let redispatchedCount = 0
  for (const source of ['admin', 'a2a'] as const) {
    const redispatched = yield* recordWorkflowIntents(
      db,
      hatchet,
      source === 'a2a' ? A2A_EXPORT_GENERATE_CSV_TASK_DESC : EXPORT_GENERATE_CSV_TASK_DESC,
      stalePending
        .filter((job) => job.source === source)
        .map((job) => ({ subjectId: job.id, dedupeKey: job.id, input: { exportJobId: job.id } })),
    )
    redispatchedCount += redispatched.length
  }

  const failedStuck = yield* failStuckRunningExportJobsRepo(
    runningStuckBefore,
    '导出任务执行超时，系统已自动标记为失败，请重新发起',
    limit,
  )

  return {
    redispatchedCount,
    failedStuckCount: failedStuck,
  }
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
    if (!resource || resource.purpose !== 'export_artifact') {
      if (options?.skipMissing) {
        continue
      }
      return yield* appError('NOT_FOUND', { resource: '导出文件资源' })
    }
    files.push({ job, resource })
  }

  const principal = yield* loadPrincipalFromDb(actor.id, true)
  if (!principal) {
    return yield* appError('UNAUTHORIZED')
  }
  if (principal.isDisabled) {
    return yield* appError('ACCOUNT_DISABLED')
  }
  const authz = yield* AuthzService
  const cedarPrincipal = toAuthzPrincipalSlice(principal)
  yield* authz.authorize({
    principal: cedarPrincipal,
    action: 'export:read',
    resource: GLOBAL_RESOURCE,
  })
  const actions = new Set(jobs.map((job) => EXPORT_JOB_READ_PERMISSION[job.jobType]))
  for (const action of actions) {
    yield* authz.authorize({ principal: cedarPrincipal, action, resource: GLOBAL_RESOURCE })
  }
  const scope = resolveDataScope(principal)
  for (const { job } of files) {
    yield* assertExportOwnerAccess(principal, job.ownerId)
    if (!canDownloadExport(job, scope)) {
      return yield* appError('DATA_SCOPE_DENIED', { resource: '导出文件' })
    }
  }

  const storage = yield* StorageService
  return yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* ({ job, resource }) {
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
  expectedResourceId?: string,
) {
  const actor = yield* CurrentActor
  const job = yield* findExportJobByIdRepo(jobId)
  if (!job || (expectedResourceId !== undefined && job.resourceId !== expectedResourceId)) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  const [download] = yield* presignExportJobs(actor, [job])
  return download!
})

export const presignExportResourceDownload = Effect.fn('exports.presignResourceDownload')(
  function* (resourceId: string) {
    const job = yield* findExportJobByResourceIdRepo(resourceId)
    if (!job) {
      return yield* appError('NOT_FOUND', { resource: '导出文件资源' })
    }
    return yield* presignExportDownload(job.id, resourceId)
  },
)
