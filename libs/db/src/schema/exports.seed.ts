import type { AnyRelations } from 'drizzle-orm'

import type { ExportJobType } from '@verluma/contract'

import type { SeedDb, DemoJobSeedInput } from '../seed-types.ts'
import { exportJobs } from './exports.ts'
export const exportsAuditExample = {
  resourceType: 'export_job',
  action: 'export:create',
  before: null,
  after: { format: 'csv', jobType: 'audit_logs' },
} as const

export async function seedDemoExports<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  { nowMs, actors, hasDepartments, demoUuid, dayMs }: DemoJobSeedInput,
): Promise<void> {
  // 异步导出任务（10 条：8 succeeded + 1 failed + 1 running）
  const exportTypes: readonly ExportJobType[] = [
    'audit_logs',
    'users',
    'login_logs',
    'dicts',
    'params',
  ]
  const exportRows: Array<typeof exportJobs.$inferInsert> = Array.from({ length: 10 }, (_, idx) => {
    const seq = idx + 1
    const actor = actors[idx % 4]!
    const createdMs = nowMs - (10 - idx) * 4.5 * dayMs
    const isFailed = seq === 4
    const isRunning = seq === 10
    const status = isFailed ? 'failed' : isRunning ? 'running' : 'succeeded'
    return {
      id: demoUuid('1005', seq),
      ownerId: actor.id,
      departmentId: hasDepartments ? actor.departmentId : null,
      jobType: exportTypes[idx % exportTypes.length]!,
      status,
      format: seq % 3 === 0 ? ('xlsx' as const) : ('csv' as const),
      filters: { days: seq % 2 === 0 ? 30 : 7 },
      resourceId: null,
      rowCount: status === 'succeeded' ? 240 + seq * 315 : null,
      errorMessage: isFailed ? '导出时间窗超过单次上限，已中止生成' : null,
      createdAt: Temporal.Instant.fromEpochMilliseconds(createdMs),
      updatedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 14_000),
      completedAt:
        status === 'running' ? null : Temporal.Instant.fromEpochMilliseconds(createdMs + 14_000),
    }
  })
  await tx.insert(exportJobs).values(exportRows).onConflictDoNothing()
}
