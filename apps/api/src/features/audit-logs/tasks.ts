import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'

import { cleanupExpiredLogs } from './service.ts'

const AUDIT_CLEANUP_RETENTION_TASK = 'system.audit.cleanup-retention'

const AUDIT_CLEANUP_RETENTION_TASK_DESC = defineTaskDescriptor(
  AUDIT_CLEANUP_RETENTION_TASK,
  // 清理任务不读取业务入参，用 JSON 记录 Schema 承载任意附加载荷
  z.record(z.string(), z.json()),
)

/**
 * 日志保留清理定时任务：每日 03:00 按系统参数中的保留天数分批删除过期审计日志与登录日志。
 */
export function createTasks() {
  const cleanupTask = defineEffectTask({
    ...AUDIT_CLEANUP_RETENTION_TASK_DESC,
    description: '按保留天数分批清理过期审计日志与登录日志',
    retries: 1,
    executionTimeout: '300s',
    onCrons: ['0 3 * * *'],
    // 单飞：多实例或重叠 cron 触发时排队串行执行，杜绝同一批过期日志被并发重复清理
    concurrency: {
      expression: "'audit-log-cleanup'",
      maxRuns: 1,
      limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
    },
    isIdle: (result) =>
      result.auditDeletedCount === 0 &&
      result.loginDeletedCount === 0 &&
      result.auditArchivedCount === 0 &&
      result.loginArchivedCount === 0,
    run: () => cleanupExpiredLogs(),
  })

  return [cleanupTask] as const
}
