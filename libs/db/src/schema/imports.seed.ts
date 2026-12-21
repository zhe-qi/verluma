import type { AnyRelations } from 'drizzle-orm'

import type { SeedDb, DemoJobSeedInput } from '../seed-types.ts'
import { importJobs } from './imports.ts'
export const importsAuditExample = {
  resourceType: 'import_job',
  action: 'import:confirm',
  before: null,
  after: { jobType: 'users', rows: 45 },
} as const

export async function seedDemoImports<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  { nowMs, actors, hasDepartments, demoUuid, dayMs }: DemoJobSeedInput,
): Promise<void> {
  // 异步导入任务（10 条：7 succeeded + 2 partial_failed + 1 failed）
  const importRows: Array<typeof importJobs.$inferInsert> = Array.from({ length: 10 }, (_, idx) => {
    const seq = idx + 1
    const actor = actors[idx % 3]!
    const createdMs = nowMs - (10 - idx) * 5.2 * dayMs
    const status =
      seq === 3
        ? ('failed' as const)
        : seq === 6 || seq === 9
          ? ('partial_failed' as const)
          : ('succeeded' as const)
    const totalRows = 30 + seq * 12
    const failedRows = status === 'succeeded' ? 0 : status === 'partial_failed' ? 3 : totalRows
    const successRows = Math.max(0, totalRows - failedRows)
    return {
      id: demoUuid('1006', seq),
      ownerId: actor.id,
      departmentId: hasDepartments ? actor.departmentId : null,
      jobType: 'users' as const,
      status,
      protocolVersion: 1,
      stage: 'done',
      checkpoint: totalRows,
      validatedRows: successRows,
      reportStatus: failedRows === 0 ? 'none' : 'failed',
      originalFilename: `成员批量导入_第${seq}批.xlsx`,
      sourceObjectKey: `imports/demo/users-batch-${String(seq).padStart(2, '0')}.xlsx`,
      // 演示导入任务仅展示历史结果，使用固定的演示对象版本。
      sourceVersionId: `demo-version-${seq}`,
      totalRows,
      successRows,
      failedRows,
      errorResourceId: null,
      errorMessage:
        status === 'failed'
          ? '表头缺少必填列「部门编码」，请下载最新模板重新上传'
          : status === 'partial_failed'
            ? '3 行邮箱格式不合法，其余记录已入库'
            : null,
      createdAt: Temporal.Instant.fromEpochMilliseconds(createdMs),
      updatedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 22_000),
      completedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 22_000),
    }
  })
  await tx.insert(importJobs).values(importRows).onConflictDoNothing()
}
