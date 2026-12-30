import { z } from 'zod'

import {
  defineReadTool,
  type AiCapabilityContribution,
  type AiJson,
} from '#shared/ai/capability-types'
import { redactAiFieldsWithStats } from '#shared/ai/snapshot-projection'
import { DashboardOverviewInputSchema, PermissionSchema, isPermission } from '@verluma/contract'

import {
  AI_ORG_METRICS,
  AiOrgMetricRangeSchema,
  AiOrgMetricSchema,
  allowedOrgMetrics,
} from './ai.logic.ts'
import { queryOrgMetricsForAi } from './ai.service.ts'
import { getDashboardAuditStats, getDashboardOpsStats, getDashboardOverview } from './service.ts'

const dashboardAccess = { personal: 'ai:use', audit: 'audit:read', ops: 'ops:read' } as const
const dashboardScopes = [
  'personal',
  'audit',
  ...(isPermission('ops:read') ? ['ops' as const] : []),
] as const
const metricRange = AiOrgMetricRangeSchema.optional()

function projectMetricItem(item: AiJson): AiJson {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return null
  }
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => ['key', 'label', 'count', 'code'].includes(key)),
  )
}

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/dashboard', title: '概览看板', permission: 'ai:use' }],
    readTools: [
      defineReadTool({
        name: 'queryDashboardStats',
        description: '查询个人、审计或运维看板统计',
        shape: {
          scope: z.enum(dashboardScopes).default('personal').describe('统计范围'),
          range: DashboardOverviewInputSchema.shape.range,
        },
        required: ({ scope }) => PermissionSchema.parse(dashboardAccess[scope]),
        projectCardArgs: ({ scope }) => (scope === 'ops' ? { scope } : null),
        inputSchema(allowed, baseSchema) {
          const scopes = dashboardScopes.filter((scope) =>
            allowed.has(PermissionSchema.parse(dashboardAccess[scope])),
          )
          if (scopes.length === 0) {
            return null
          }
          const scope = z.enum(scopes)
          return z.toJSONSchema(
            baseSchema.extend({
              scope: (scopes.includes('personal') ? scope.default('personal') : scope).describe(
                '统计范围',
              ),
            }),
            { io: 'input' },
          )
        },
        modelFields: [
          'range',
          'trend',
          'kpis',
          'moduleActivity',
          'loginSecurity',
          'asyncHealthKpi',
          'healthRadar',
        ],
        execute: ({ scope, range }) => {
          const read = {
            personal: getDashboardOverview,
            audit: getDashboardAuditStats,
            ops: getDashboardOpsStats,
          }
          return read[scope]({ range })
        },
      }),
      defineReadTool({
        name: 'queryOrgMetrics',
        description:
          '只统计当前操作者权限范围内的组织数据，不应用页面筛选，不能用于判断成员权限。range 仅用于按动作统计审计事件。',
        shape: { metric: AiOrgMetricSchema, range: metricRange },
        required: ({ metric }) => AI_ORG_METRICS[metric].requiredPermissions,
        inputSchema(allowed, baseSchema) {
          const metrics = allowedOrgMetrics(allowed)
          return metrics.length
            ? z.toJSONSchema(baseSchema.extend({ metric: z.enum(metrics) }), { io: 'input' })
            : null
        },
        projectForModel(value, redactFields) {
          const { value: redacted, hits } = redactAiFieldsWithStats(value, redactFields)
          if (Array.isArray(redacted)) {
            return { value: redacted.map(projectMetricItem), hits }
          }
          if (redacted === null || typeof redacted !== 'object') {
            return { value: null, hits }
          }
          const { items, ...metadata } = redacted
          return {
            value: {
              ...Object.fromEntries(
                Object.entries(metadata).filter(([key]) =>
                  ['metric', 'range', 'countUnit', 'total'].includes(key),
                ),
              ),
              ...(Array.isArray(items) && { items: items.map(projectMetricItem) }),
            },
            hits,
          }
        },
        execute: queryOrgMetricsForAi,
      }),
    ],
  }
}
