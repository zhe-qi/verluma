import { Effect } from 'effect'
import { z } from 'zod'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { authorizeAction } from '#shared/data-scope'
import { ListAuditLogsInputSchema, ListLoginLogsInputSchema } from '@verluma/contract'

import { getAuditLogById, listAuditLogs, listLoginLogs } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/audit-logs', title: '审计日志', permission: 'audit:read' }],
    readTools: [
      defineReadTool({
        name: 'queryAuditLogs',
        description: '分页查询操作审计或登录安全日志',
        shape: {
          page: z.int().min(1).default(1).describe('页码，默认 1'),
          pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
          kind: z
            .enum(['operation', 'login'])
            .default('operation')
            .describe('日志类型，默认操作审计'),
          keyword: z.string().trim().max(100).optional().describe('搜索关键词'),
          action: ListAuditLogsInputSchema.shape.action,
          resourceType: ListAuditLogsInputSchema.shape.resourceType,
          eventType: ListLoginLogsInputSchema.shape.eventType,
          username: ListLoginLogsInputSchema.shape.username,
          startAt: ListLoginLogsInputSchema.shape.startAt,
          endAt: ListLoginLogsInputSchema.shape.endAt,
        },
        required: 'audit:read',
        modelFields: [
          'id',
          'action',
          'resourceType',
          'resourceId',
          'actorName',
          'username',
          'eventType',
          'status',
          'createdAt',
        ],
        execute: ({ kind, ...input }) =>
          kind === 'login'
            ? listLoginLogs(ListLoginLogsInputSchema.parse(input))
            : listAuditLogs(ListAuditLogsInputSchema.parse(input)),
      }),
    ],
    verifyAuditLogAccess: (auditLogId) =>
      Effect.gen(function* () {
        yield* authorizeAction('audit:read')
        yield* getAuditLogById(auditLogId)
      }),
  }
}
