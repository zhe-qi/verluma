import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Cause, Clock, Effect, Exit, Option } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import { defineEffectTask, defineTaskDescriptor, HatchetService } from '#infra/hatchet.layer'
import { InboxService } from '#infra/inbox.layer'
import { createStorageObjectKey, StorageService } from '#infra/storage.layer'
import {
  fileTaskOptions,
  runTransferStage,
  transferTimedOut,
  verifyTransferPolicy,
  isTransientTransferError,
} from '#infra/transfer-policy'
import { currentInstant } from '#shared/current-instant'
import { AppError, appError, isAppErrorLike } from '#shared/errors'
import { withJobClaim, type RunAttempt } from '#shared/job-attempt'
import { SseHubService } from '#shared/sse-hub'
import { ERROR_CATALOG } from '@verluma/contract/errors'
import { CurrentWideEvent } from '@verluma/runtime'

import { deleteQueuedObjectImmediately } from '../resources/tasks.ts'
import {
  IMPORT_ATTEMPT_LIMIT,
  INVALID_IMPORT_HEADERS,
  IMPORT_SOURCE_TICKET_TTL_MINUTES,
  importPolicy,
  resolveImportFinalStatus,
} from './logic.ts'
import {
  enqueueImport,
  importTasks,
  queuedStage,
  requireImportStageFormats,
  type ImportTaskInput,
} from './ports.ts'
import {
  authorizeImportOwner,
  generateReport,
  commitRows,
  invalidValidation,
  preflightRows,
  verifyRecords,
} from './provisioning.ts'
import {
  deleteExpiredImportJobsBatchRepo,
  claimImportJobAtomicRepo,
  endImportAttemptRepo,
  findImportJobByIdRepo,
  findReconcileCandidatesRepo,
  lockActiveImportRepo,
  noteImportInspectionRepo,
  queueObsoleteImportAttemptRepo,
  reapExpiredImportSourcesRepo,
  registerReportRepo,
  retireImportSourcesRepo,
  updateImportJobRepo,
  pruneImportRecordsRepo,
  type ImportJobRow,
  type ImportStageTask,
} from './repo.ts'

type Claimed = NonNullable<Effect.Success<ReturnType<typeof claimImportJobAtomicRepo>>>

const finish = Effect.fnUntraced(function* (
  job: ImportJobRow,
  options: { errorCode?: string; report?: NonNullable<ImportJobRow['snapshot']> } = {},
) {
  const { errorCode, report } = options
  const now = yield* currentInstant
  const reportFailed = job.stage === 'report' && !!errorCode
  const status =
    errorCode && !reportFailed
      ? 'failed'
      : resolveImportFinalStatus(job.totalRows!, job.successRows!, job.failedRows!)
  const errorMessage = reportFailed
    ? '报告生成失败，已提交行不受影响，请分页查看问题'
    : errorCode === 'DEADLINE_EXCEEDED'
      ? '当前阶段已过期，已提交行保持不变'
      : errorCode === 'INVALID_IMPORT_HEADERS'
        ? INVALID_IMPORT_HEADERS
        : errorCode === 'UNPROCESSABLE_ENTITY'
          ? '导入源文件未通过格式、内容或预算校验'
          : errorCode
            ? '导入任务执行失败，请检查源文件、账号权限与部署配置'
            : null
  const errorResourceId = report ? yield* registerReportRepo(job, report) : null
  const saved = yield* updateImportJobRepo(
    job,
    {
      stage: 'done',
      status,
      errorCode: errorCode ?? null,
      errorMessage,
      reportStatus: report ? 'succeeded' : reportFailed ? 'failed' : 'none',
      errorResourceId,
      completedAt: now,
      attemptId: null,
      runId: null,
      deadlineAt: null,
    },
    Boolean(errorCode),
  )
  yield* endImportAttemptRepo(job, errorCode)
  const cleanup = yield* retireImportSourcesRepo(job)
  const meta = {
    jobId: job.id,
    jobType: job.jobType,
    status,
    totalRows: saved.totalRows,
    successRows: saved.successRows,
    failedRows: saved.failedRows,
    errorResourceId,
  }
  const inbox = yield* Effect.serviceOption(InboxService)
  if (Option.isSome(inbox)) {
    yield* inbox.value.deliver({
      recipientId: job.ownerId,
      category: 'import',
      title:
        status === 'failed'
          ? '异步导入失败'
          : status === 'partial_failed'
            ? '异步导入部分成功'
            : '异步导入已完成',
      content:
        '文件 ' +
        job.originalFilename +
        ' 处理结束，成功 ' +
        (saved.successRows ?? 0) +
        ' 行，失败 ' +
        (saved.failedRows ?? 0) +
        ' 行。' +
        (errorMessage ?? (report ? '请下载错误报告。' : '')),
      actionUrl: `/system/exports?tab=imports&id=${job.id}`,
      meta,
    })
  }
  const hub = yield* SseHubService
  const db = yield* DbService
  const storage = yield* StorageService
  for (const key of cleanup) {
    yield* db.onAfterCommit(
      deleteQueuedObjectImmediately(key).pipe(
        Effect.provideService(DbService, db),
        Effect.provideService(StorageService, storage),
      ),
    )
  }
  yield* db.onAfterCommit(
    hub.publish(job.ownerId, {
      event: status === 'failed' ? 'import.failed' : 'import.completed',
      data: meta,
    }),
  )
  return { outcome: status, ...meta }
})

const queueReport = Effect.fnUntraced(function* (job: ImportJobRow) {
  // 报告格式已在受理时固定。缺件时保留待处理阶段，由巡检在期限内重新投递。
  if (yield* Effect.isSuccess(requireImportStageFormats(job))) {
    yield* enqueueImport(job.id, 'report')
  }
  return { outcome: 'report' as const }
})

const executeStage = Effect.fnUntraced(function* (job: Claimed) {
  if (
    !job.sourceResourceId ||
    !job.sourceSize ||
    !job.deadlineAt ||
    !job.queuedAt ||
    String(job.jobType) !== 'users'
  ) {
    return yield* invalidValidation()
  }
  yield* requireImportStageFormats(job)
  const frozen = yield* verifyTransferPolicy('imports', importPolicy(job.policy)?.budget)
  const nowMs = yield* Clock.currentTimeMillis
  const wide = yield* CurrentWideEvent
  wide?.addField('importStage', job.stage)
  wide?.addField('importAttempt', job.attempts)
  wide?.addField('importWaitMs', Math.max(0, nowMs - job.queuedAt.epochMilliseconds))
  wide?.addField('importSourceBytes', job.sourceSize)
  const timeoutMs =
    job.deadlineAt.epochMilliseconds - nowMs - Math.min(1000, Math.ceil(frozen.timeoutMs / 10))
  if (timeoutMs <= 0) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      retryable: false,
      why: '导入阶段剩余时间不足',
    })
  }
  const policy = { ...frozen, timeoutMs: Math.min(timeoutMs, frozen.timeoutMs) }
  const db = yield* DbService
  if (job.stage === 'preflight') {
    const validation = yield* preflightRows(job, job.objectKey!, policy)
    wide?.addField('importTotalRows', validation.totalRows)
    wide?.addField('importValidatedRows', validation.validatedRows)
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const current = yield* lockActiveImportRepo(job)
        yield* authorizeImportOwner(job, true)
        const now = yield* currentInstant
        yield* endImportAttemptRepo(job)
        if (validation.validatedRows === 0) {
          const pending = yield* updateImportJobRepo(current, {
            ...validation,
            ...queuedStage('report', frozen, now),
            reportStatus: 'pending',
          })
          return yield* queueReport(pending)
        }
        yield* updateImportJobRepo(current, {
          ...validation,
          stage: 'confirmation',
          status: 'pending',
          attemptId: null,
          runId: null,
          deadlineAt: now.add({ hours: 24 }),
        })
        return { outcome: 'confirmation' as const }
      }),
    )
  }
  if (job.stage === 'commit') {
    yield* commitRows(job, policy)
  }
  const report =
    job.stage === 'report' ? yield* generateReport(job, job.objectKey!, policy) : undefined
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const current = yield* lockActiveImportRepo(job)
      if (
        !current.totalRows ||
        (current.successRows ?? 0) + (current.failedRows ?? 0) !== current.totalRows ||
        (job.stage === 'commit' && current.checkpoint !== current.totalRows)
      ) {
        return yield* invalidValidation()
      }
      wide?.addField('importCheckpoint', current.checkpoint)
      wide?.addField('importSuccessRows', current.successRows ?? 0)
      wide?.addField('importFailedRows', current.failedRows ?? 0)
      if (job.stage === 'commit' && current.failedRows) {
        yield* endImportAttemptRepo(job)
        const pending = yield* updateImportJobRepo(current, {
          ...queuedStage('report', frozen, yield* currentInstant),
          reportStatus: 'pending',
        })
        return yield* queueReport(pending)
      }
      if (report) {
        yield* authorizeImportOwner(job, true)
      }
      return yield* finish(current, report ? { report } : {})
    }),
  )
})

const retryStage = Effect.fnUntraced(function* (job: ImportJobRow, code: string) {
  yield* endImportAttemptRepo(job, code)
  yield* updateImportJobRepo(job, {
    status: 'pending',
    attemptId: null,
    runId: null,
    errorCode: code,
    ...(job.stage === 'report' ? { reportStatus: 'pending' as const } : {}),
    ...(job.stage === 'preflight' ? { totalRows: null } : {}),
  })
})

const handleAttempt = Effect.fnUntraced(function* (job: Claimed | null, run: RunAttempt) {
  if (!job) {
    return { outcome: 'skipped' as const }
  }
  const result = yield* runTransferStage(run, job.deadlineAt, executeStage(job))
  if (Exit.isSuccess(result)) {
    return result.value
  }
  const failure = Cause.squash(result.cause)
  const interrupted = Cause.hasInterrupts(result.cause)
  const errorCode = transferTimedOut(failure)
    ? 'DEADLINE_EXCEEDED'
    : interrupted
      ? 'INTERRUPTED'
      : isAppErrorLike(failure)
        ? failure.code === 'UNPROCESSABLE_ENTITY' &&
          failure.params?.reason === INVALID_IMPORT_HEADERS
          ? 'INVALID_IMPORT_HEADERS'
          : failure.code
        : 'INTERNAL_SERVER_ERROR'
  const db = yield* DbService
  let cleanupKey = job.objectKey
  const decision = yield* db.withTransaction(
    Effect.gen(function* () {
      const current = yield* findImportJobByIdRepo(job.id, true)
      if (current?.attemptId !== job.attemptId || current.status !== 'running') {
        cleanupKey = job.objectKey
          ? yield* queueObsoleteImportAttemptRepo(job.id, job.attemptId)
          : null
        return 'obsolete' as const
      }
      const now = yield* currentInstant
      const expired = !current.deadlineAt || Temporal.Instant.compare(current.deadlineAt, now) <= 0
      if (
        !expired &&
        isAppErrorLike(failure) &&
        failure.code === 'STATE_TRANSITION_CONFLICT' &&
        failure.params?.['resource'] === '文件任务策略'
      ) {
        yield* endImportAttemptRepo(job, 'POLICY_CHANGED')
        yield* updateImportJobRepo(current, {
          status: 'pending',
          attemptId: null,
          runId: null,
          errorCode: 'POLICY_CHANGED',
          errorMessage: '安全预算已收紧，任务暂停，请重新验证文件',
        })
        return 'paused' as const
      }
      if (
        !expired &&
        !interrupted &&
        current.attempts < IMPORT_ATTEMPT_LIMIT &&
        isTransientTransferError(failure) &&
        (yield* Effect.isSuccess(requireImportStageFormats(current)))
      ) {
        yield* retryStage(current, errorCode)
        return 'retry' as const
      }
      yield* finish(current, { errorCode: expired ? 'DEADLINE_EXCEEDED' : errorCode })
      return 'failed' as const
    }),
  )
  if (cleanupKey) {
    yield* deleteQueuedObjectImmediately(cleanupKey)
  }
  if (interrupted) {
    return yield* Effect.failCause(result.cause)
  }
  if (decision === 'obsolete') {
    return { outcome: 'skipped' as const }
  }
  if (isAppErrorLike(failure) && failure.code !== 'INTERNAL_SERVER_ERROR') {
    // Hatchet 和宽事件会记录错误摘要。只带回目录中的错误码，不携带上游消息、参数或原因链。
    return yield* new AppError({
      code: failure.code,
      status: ERROR_CATALOG[failure.code].status,
      message: '导入任务执行失败，请查看任务记录',
      retryable: false,
    })
  }
  return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
    why: '导入任务执行失败',
    ...(decision === 'retry' ? {} : { retryable: false }),
  })
})

export const executeImportJob = Effect.fn('imports.execute')(function* (
  stage: ImportStageTask,
  input: ImportTaskInput,
  runId: string,
) {
  if (!importTasks[stage].inputSchema.safeParse(input).success || !runId) {
    return yield* invalidValidation()
  }
  const objectKey =
    stage === 'commit'
      ? null
      : yield* createStorageObjectKey(stage === 'preflight' ? 'imports/sources' : 'imports/reports')
  const db = yield* DbService
  // 领取后核对实际任务，缺件时连同尝试次数一起回滚，保留原任务与检查点。
  const claim = db.withTransaction(
    claimImportJobAtomicRepo(input.importJobId, stage, runId, objectKey).pipe(
      Effect.tap((job) => (job ? requireImportStageFormats(job) : Effect.void)),
    ),
  )
  return yield* withJobClaim(claim, handleAttempt)
})

export const reconcileImportAttempt = Effect.fnUntraced(function* (
  candidate: ImportJobRow,
  now: Temporal.Instant,
) {
  const hatchet = yield* HatchetService
  const db = yield* DbService
  const expired = Temporal.Instant.compare(candidate.deadlineAt!, now) <= 0
  if (candidate.status === 'running') {
    const state = candidate.runId ? yield* hatchet.runState(candidate.runId) : 'unknown'
    if (state !== 'finished') {
      if (state === 'unknown') {
        yield* Effect.logWarning('无法核实调度状态，暂停接管并保留导入源', { id: candidate.id })
      }
      if (state === 'active' && expired && candidate.runId) {
        yield* hatchet.cancelRun(candidate.runId)
      }
      yield* noteImportInspectionRepo(candidate, now)
      return 0
    }
  }
  if (!expired && candidate.status === 'running' && candidate.stage !== 'preflight') {
    const verified = yield* verifyRecords(candidate).pipe(Effect.result)
    if (verified._tag === 'Failure') {
      yield* Effect.logWarning('导入检查点无法核实，暂停接管', { id: candidate.id })
      yield* noteImportInspectionRepo(candidate, now)
      return 0
    }
  }
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const job = yield* findImportJobByIdRepo(candidate.id, true)
      if (
        !job ||
        job.status !== candidate.status ||
        job.stage !== candidate.stage ||
        job.attemptId !== candidate.attemptId ||
        job.attempts !== candidate.attempts ||
        job.checkpoint !== candidate.checkpoint ||
        job.updatedAt.toString() !== candidate.updatedAt.toString()
      ) {
        return 0
      }
      if (expired || job.attempts >= IMPORT_ATTEMPT_LIMIT) {
        yield* finish(job, { errorCode: expired ? 'DEADLINE_EXCEEDED' : 'ATTEMPTS_EXHAUSTED' })
        return 'expired' as const
      }
      if (
        job.stage === 'confirmation' ||
        job.stage === 'done' ||
        job.stage === 'cancelled' ||
        job.errorCode === 'POLICY_CHANGED'
      ) {
        return 0
      }
      if (!(yield* Effect.isSuccess(requireImportStageFormats(job)))) {
        if (job.status === 'running') {
          yield* noteImportInspectionRepo(job, now)
        } else {
          yield* updateImportJobRepo(job, { status: 'pending' })
        }
        return 0
      }
      if (job.status === 'running') {
        yield* retryStage(job, 'SCHEDULER_FINISHED')
      } else {
        yield* updateImportJobRepo(job, { status: 'pending' })
      }
      return (yield* enqueueImport(job.id, job.stage)).length
    }),
  )
})

export const reconcileStaleImportJobs = Effect.fn('imports.reconcile')(function* (limit = 50) {
  const now = yield* currentInstant
  const stale = yield* findReconcileCandidatesRepo(
    now,
    limit,
    Object.values(importTasks).map((task) => task.name),
  )
  let redispatchedCount = 0,
    expiredCount = 0
  for (const candidate of stale) {
    const count = yield* reconcileImportAttempt(candidate, now)
    if (count === 'expired') {
      expiredCount++
    } else {
      redispatchedCount += count
    }
  }
  const tickets = yield* reapExpiredImportSourcesRepo(
    now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
    limit,
  )
  for (const ticket of tickets) {
    yield* deleteQueuedObjectImmediately(ticket.objectKey)
  }
  const pruned = yield* pruneImportRecordsRepo(now.subtract({ hours: 24 }))
  if (!stale.length && !tickets.length && pruned === 0) {
    const wide = yield* CurrentWideEvent
    wide?.addField('jobIdle', true)
  }
  return { redispatchedCount, expiredCount, pruned }
})

const cleanupTask = defineTaskDescriptor(
  'system.imports.cleanup-expired-jobs',
  z.record(z.string(), z.json()),
)

const cleanupExpiredJobs = Effect.fn('imports.cleanupExpiredJobs')(function* () {
  const now = yield* currentInstant
  const cutoff = now.subtract({ hours: 90 * 24 })
  const batchLimit = 500
  let total = 0
  for (let batch = 0; batch < 20; batch += 1) {
    const deleted = yield* deleteExpiredImportJobsBatchRepo(cutoff, now, batchLimit)
    total += deleted
    if (deleted < batchLimit) {
      break
    }
  }
  return { importJobs: total }
})

function stageTask(stage: ImportStageTask) {
  return defineEffectTask({
    ...importTasks[stage],
    ...fileTaskOptions('imports'),
    outbox: true,
    retries: 2,
    description: '异步用户导入，按不可变快照执行预检、确认后的逐行提交或独立报告',
    run: (input, ctx) => executeImportJob(stage, input, ctx.runId),
  })
}

export function createTasks() {
  const reconcileTask = defineEffectTask({
    ...defineTaskDescriptor('system.import.reconcile', z.record(z.string(), z.json())),
    description: '核实调度状态和检查点，补投或回收过期任务',
    retries: 1,
    executionTimeout: '60s',
    onCrons: ['* * * * *'],
    run: () => reconcileStaleImportJobs(),
  })

  const cleanupExpiredJobsTask = defineEffectTask({
    ...cleanupTask,
    description: '分批清理过期导入终态任务及其产物',
    onCrons: ['30 3 * * *'],
    retries: 1,
    executionTimeout: '300s',
    concurrency: {
      expression: "'imports-expired-jobs-cleanup'",
      maxRuns: 1,
      limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
    },
    isIdle: (result) => result.importJobs === 0,
    run: () => cleanupExpiredJobs(),
  })

  return [
    stageTask('preflight'),
    stageTask('commit'),
    stageTask('report'),
    reconcileTask,
    cleanupExpiredJobsTask,
  ] as const
}
