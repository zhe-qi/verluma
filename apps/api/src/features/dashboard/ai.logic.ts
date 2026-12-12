import { z } from 'zod'

import { type Permission, isPermission } from '@verluma/contract'

export const AI_ORG_METRICS = {
  users_by_status: {
    requiredPermissions: ['user:read'],
    countUnit: '去重用户数',
    label: '按状态统计用户',
  },
  users_by_department: {
    requiredPermissions: ['user:read', ...['department:read'].filter(isPermission)],
    countUnit: '按部门去重用户数（Top 50）',
    label: '按部门统计用户',
  },
  users_by_role: {
    requiredPermissions: ['user:read', 'role:read'],
    countUnit: '每角色去重用户数',
    label: '按角色统计用户',
  },
  audit_by_action: {
    requiredPermissions: ['audit:read'],
    countUnit: '操作审计事件数（Top 50）',
    label: '按动作统计审计日志',
  },
} as const satisfies Record<
  string,
  { requiredPermissions: readonly Permission[]; countUnit: string; label: string }
>

export const AiOrgMetricSchema = z.keyof(z.object(AI_ORG_METRICS))
export type AiOrgMetric = z.infer<typeof AiOrgMetricSchema>

export function allowedOrgMetrics(allowed: ReadonlySet<Permission>): AiOrgMetric[] {
  return AiOrgMetricSchema.options.filter(
    (metric) =>
      (metric !== 'users_by_department' || isPermission('department:read')) &&
      AI_ORG_METRICS[metric].requiredPermissions.every((p) => allowed.has(p)),
  )
}

export const AiOrgMetricRangeSchema = z.enum(['7d', '30d', '90d']).default('30d')
