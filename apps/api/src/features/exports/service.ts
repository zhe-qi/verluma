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
import { buildStyledXlsx } from '#infra/spreadsheet'
import { StorageService, createStorageObjectKey } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction, toAuthzPrincipalSlice, type AuthenticatedUser } from '#shared/data-scope'
import { appError, isAppErrorLike } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  buildOffsetPage,
  buildCursorPage,
  type CreateExportJobInput,
  type ExportJob,
  type ExportDownloadOutput,
  type ListExportJobsInput,
} from '@verluma/contract'

import { attachExportWatermarkFileHash, issueExportWatermarkRecord } from '../watermarks/service.ts'
import {
  A2A_EXPORT_FILTER_KEY,
  EXPORT_JOB_READ_PERMISSION,
  buildUtf8BomCsv,
  canDownloadExport,
  recordExportScope,
  evaluateExportJobDownload,
  formatExportDataset,
  parseExportFilters,
  toExportJob,
} from './logic.ts'
import {
  EXPORT_DATASET_LIMIT,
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
  loadExportDatasetRepo,
} from './repo.ts'

export const EXPORT_GENERATE_CSV_TASK = 'system.export.generate-csv'
export const A2A_EXPORT_GENERATE_CSV_TASK = 'system.export.generate-a2a-csv'
export const EXPORT_RECONCILE_TASK = 'system.export.reconcile'

export const EXPORT_GENERATE_CSV_TASK_DESC = defineTaskDescriptor(
  EXPORT_GENERATE_CSV_TASK,
  z.object({ exportJobId: z.string().min(1) }),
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

export const createExportJob = Effect.fn('exports.create')(function* (
  input: CreateExportJobInput,
  a2aMessageId?: string,
) {
  // 除路由级 export:create 外，强制按目标 jobType 校验对应业务读权限，彻底堵住越权导出
  const requiredReadPerm = EXPORT_JOB_READ_PERMISSION[input.jobType]
  const actor = yield* authorizeAction(requiredReadPerm)
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const audit = yield* AuditService
  const filters = input.filters === undefined ? null : { ...input.filters }
  if (filters !== null) {
    delete filters[A2A_EXPORT_FILTER_KEY]
  }

  const create = (a2a: boolean) =>
    Effect.gen(function* () {
      // 水印记录与导出任务同事务落库，保证 `export:create` 审计快照与 DTO 携带同一追踪码
      const watermark = yield* issueExportWatermarkRecord({
        userId: actor.id,
        departmentId: actor.departmentId,
        jobType: input.jobType,
      })
      const created = yield* createExportJobRepo({
        ownerId: actor.id,
        departmentId: actor.departmentId,
        jobType: input.jobType,
        format: input.format,
        filters: a2a ? { ...filters, [A2A_EXPORT_FILTER_KEY]: true } : filters,
        watermarkRecordId: watermark.id,
        traceCode: watermark.traceCode,
      })

      const dto = toExportJob(created)
      yield* audit.record('export_job', {
        action: 'export:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      yield* db.onAfterCommit(
        hatchet.runNoWait(
          a2a ? A2A_EXPORT_GENERATE_CSV_TASK_DESC : EXPORT_GENERATE_CSV_TASK_DESC,
          { exportJobId: dto.id },
          reqCtx?.traceId !== undefined ? { traceId: reqCtx.traceId } : undefined,
        ),
      )
      return dto
    })

  // 任务落库与审计同事务提交，派发在提交后执行，失败由定时巡检补投。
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

export const getA2aExportJob = Effect.fn('exports.getA2a')(function* (id: string) {
  const actor = yield* authorizeAction(EXPORT_JOB_READ_PERMISSION.dicts)
  const job = yield* getExportJobById(id)
  if (
    job.ownerId !== actor.id ||
    job.jobType !== 'dicts' ||
    job.format !== 'csv' ||
    job.filters?.[A2A_EXPORT_FILTER_KEY] !== true
  ) {
    return yield* appError('NOT_FOUND', { resource: '导出任务' })
  }
  return job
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
 * 解析并确保导出任务持有水印追踪码：
 * - 新任务在创建事务内已签发，直接复用，避免同一文件出现两条追踪记录；
 * - 水印功能上线前创建的历史任务在执行时兜底补签，随终态回写任务行，
 *   使 `lookupWatermark({ traceCode })` 反查仍能定位到导出任务与导出者。
 */
const ensureExportWatermark = Effect.fnUntraced(function* (job: {
  readonly ownerId: string
  readonly departmentId: string | null
  readonly jobType: string
  readonly watermarkRecordId: string | null
  readonly traceCode: string | null
}) {
  if (job.watermarkRecordId !== null && job.traceCode !== null) {
    return { watermarkRecordId: job.watermarkRecordId, traceCode: job.traceCode }
  }
  const issued = yield* issueExportWatermarkRecord({
    userId: job.ownerId,
    departmentId: job.departmentId,
    jobType: job.jobType,
  })
  return { watermarkRecordId: issued.id, traceCode: issued.traceCode }
})

/**
 * Hatchet Worker 执行异步 CSV 导出一条龙：
 * 1. 条件原子抢占 `pending -> running`；
 * 2. 复核触发者当前账号状态、目标业务读权限与行级 DataScope（严禁导出超范围数据），并按 `filters` 白名单过滤；
 * 3. 通过 `StorageService.putObject` 写入私有桶 `exports/` 前缀 → 原子登记 `resources` 并置 `succeeded`（DB 失败时补偿删对象）；
 * 4. 通过 `SseHubService` 向任务发起人推送 `export.completed` 实时通知。
 */
export const executeExportCsvJob = Effect.fn('exports.executeCsvJob')(function* (
  exportJobId: string,
  hasRetryRemaining = false,
) {
  const claimed = yield* claimExportJobAtomicRepo(exportJobId)
  if (!claimed) {
    return { outcome: 'skipped' as const, rowCount: 0, resourceId: null }
  }

  const db = yield* DbService
  const storage = yield* StorageService
  const sseHub = yield* SseHubService
  const authz = yield* AuthzService
  const maybeInbox = yield* Effect.serviceOption(InboxService)
  const maybeAudit = yield* Effect.serviceOption(AuditService)

  const runResult = yield* Effect.exit(
    Effect.gen(function* () {
      const watermark = yield* ensureExportWatermark(claimed)
      const exportedAt = (yield* currentInstant).toString()

      const principal = yield* loadPrincipalFromDb(claimed.ownerId)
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
      const parsedFilter = parseExportFilters(claimed.jobType, claimed.filters)
      const dataset = yield* loadExportDatasetRepo(parsedFilter, scopePlan)
      if (dataset.rows.length > EXPORT_DATASET_LIMIT) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `导出结果超过 ${EXPORT_DATASET_LIMIT} 行，请缩小筛选范围后重新发起`,
        })
      }
      const { headers, rows } = formatExportDataset(dataset)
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
                // 页眉页脚与工作簿属性携带追踪码，仅用于溯源，不写入任何数据行
                watermark: {
                  traceCode: watermark.traceCode,
                  exportedAt,
                  jobId: claimed.id,
                  jobType: claimed.jobType,
                },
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
            yield* storage.deleteObject(objectKey).pipe(Effect.ignore)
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
                  watermarkRecordId: watermark.watermarkRecordId,
                  traceCode: watermark.traceCode,
                  objectKey,
                  claimedAt: claimed.updatedAt,
                  filters: recordExportScope(claimed.filters, scopePlan),
                  filename,
                  mimeType,
                  sizeBytes: buffer.byteLength,
                  checksumSha256,
                  rowCount: rows.length,
                })
                // 回填文件指纹，使离线文件 SHA-256 可反查到导出者与导出任务
                const hashAttached = yield* attachExportWatermarkFileHash(
                  watermark.watermarkRecordId,
                  checksumSha256,
                )
                if (!hashAttached) {
                  return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
                    why: '导出水印追踪记录缺失，无法回填文件指纹',
                  })
                }
                if (Option.isSome(maybeAudit)) {
                  // Worker 无 HTTP 请求上下文时 AuditService 仍可落库，快照显式记录导出者与追踪码
                  yield* maybeAudit.value.record('export_job', {
                    action: 'export:complete',
                    resourceId: claimed.id,
                    afterSnapshot: {
                      jobId: claimed.id,
                      ownerId: claimed.ownerId,
                      jobType: claimed.jobType,
                      format: claimed.format,
                      resourceId,
                      traceCode: watermark.traceCode,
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
            yield* storage.deleteObject(objectKey).pipe(Effect.ignore)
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
    yield* Effect.uninterruptible(
      finishFailedExportAttemptRepo(claimed.id, claimed.updatedAt, { status: 'pending' }),
    )
    return yield* Effect.failCause(runResult.cause)
  }
  const safeErrorMessage = isAppErrorLike(failure)
    ? failure.message
    : '导出任务执行失败，请稍后重试或联系管理员'
  // 在不可中断区回写 failed 与推送通知，防止超时取消导致任务永久卡死在 running
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const transitioned = yield* finishFailedExportAttemptRepo(claimed.id, claimed.updatedAt, {
        status: 'failed',
        errorMessage: safeErrorMessage,
      }).pipe(Effect.catch(() => Effect.succeed(false)))
      // 仅当真正从 running 跃迁为 failed 时才补发失败通知；已终态（0 行命中）说明
      // 事务内已发出成功通知，此时不得再发失败站内信/SSE 造成前后矛盾
      if (!transitioned) {
        return
      }
      if (Option.isSome(maybeInbox)) {
        yield* maybeInbox.value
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
          .pipe(Effect.ignore)
      }
      yield* sseHub
        .publish(claimed.ownerId, {
          event: 'export.failed',
          data: { jobId: claimed.id, jobType: claimed.jobType },
        })
        .pipe(Effect.ignore)
    }),
  )

  return yield* Effect.failCause(runResult.cause)
})

/**
 * 异步导出任务定时巡检兜底（对齐 `webhook.reconcile` 范式）：
 * - 重新派发超过阈值仍处于 `pending` 的任务（弥补 `onAfterCommit` 触发 Hatchet 瞬断丢失）；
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

  const stalePending = yield* findStalePendingExportJobsRepo(pendingStaleBefore, limit)
  const dispatchResults =
    stalePending.length > 0
      ? yield* Effect.forEach(
          stalePending,
          (job) =>
            hatchet
              .runNoWait(
                job.filters?.[A2A_EXPORT_FILTER_KEY] === true
                  ? A2A_EXPORT_GENERATE_CSV_TASK_DESC
                  : EXPORT_GENERATE_CSV_TASK_DESC,
                { exportJobId: job.id },
              )
              .pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              ),
          { concurrency: 5 },
        )
      : []
  const redispatchedCount = dispatchResults.filter(Boolean).length

  const failedStuck = yield* failStuckRunningExportJobsRepo(
    runningStuckBefore,
    '导出任务执行超时，系统已自动标记为失败，请重新发起',
    limit,
  )

  return {
    redispatchedCount,
    failedStuckCount: failedStuck.length,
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
    if (!resource) {
      if (options?.skipMissing) {
        continue
      }
      return yield* appError('NOT_FOUND', { resource: '导出文件资源' })
    }
    files.push({ job, resource })
  }

  const principal = yield* loadPrincipalFromDb(actor.id)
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
  for (const { job, resource } of files) {
    yield* assertExportOwnerAccess(principal, job.ownerId)
    if (!canDownloadExport(job, resource.objectKey, scope)) {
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
