import { Effect } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import { HatchetService, defineTaskDescriptor } from '#infra/hatchet.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { requireTransferFormat } from '#infra/table-capabilities'
import { type TransferPolicy } from '#infra/transfer-policy'
import { appError } from '#shared/errors'

import { IMPORT_PROTOCOL_VERSION, importFormat, importPolicy } from './logic.ts'
import { type ImportStageTask, type ImportJobRow } from './repo.ts'

export const requireImportFormat = Effect.fnUntraced(function* (filename: string) {
  const format = importFormat(filename)
  if (!format) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入文件扩展名无效' })
  }
  yield* requireTransferFormat(format)
  return format
})

export const requireImportStageFormats = Effect.fnUntraced(function* (job: ImportJobRow) {
  yield* requireImportFormat(job.originalFilename)
  if (job.stage === 'report') {
    const format = importPolicy(job.policy)?.reportFormat
    if (!format) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入报告格式无效' })
    }
    yield* requireTransferFormat(format)
  }
})

const input = z.strictObject({
  importJobId: z.uuid(),
  protocolVersion: z.literal(IMPORT_PROTOCOL_VERSION),
  outboxEventId: z.uuid().optional(),
})
export type ImportTaskInput = z.infer<typeof input>
export const importTasks = {
  preflight: defineTaskDescriptor('system.import.preflight', input),
  commit: defineTaskDescriptor('system.import.commit', input),
  report: defineTaskDescriptor('system.import.report', input),
}

export function queuedStage(stage: ImportStageTask, policy: TransferPolicy, now: Temporal.Instant) {
  return {
    stage,
    status: 'pending' as const,
    attempts: 0,
    attemptId: null,
    runId: null,
    queuedAt: now,
    deadlineAt: now.add({ milliseconds: policy.timeoutMs }),
  }
}

export const enqueueImport = Effect.fnUntraced(function* (id: string, stage: ImportStageTask) {
  return yield* recordWorkflowIntents(yield* DbService, yield* HatchetService, importTasks[stage], [
    {
      subjectId: id,
      dedupeKey: id,
      input: { importJobId: id, protocolVersion: IMPORT_PROTOCOL_VERSION },
    },
  ])
})
