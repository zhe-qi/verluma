import { Effect } from 'effect'
import { z } from 'zod'

import {
  aiKeywordSchema,
  aiPaginationShape,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai/capability-types'
import { authorizeAction } from '#shared/data-scope/access'
import { ListAuditLogsInputSchema, ListLoginLogsInputSchema } from '@verluma/contract'

import { getAuditLogById, listAuditLogs, listLoginLogs } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/audit-logs',
        title: '审计日志',
        permission: 'audit:read',
        search: ['keyword'],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'queryAuditLogs',
        description: '分页查询操作审计或登录安全日志',
        shape: {
          ...aiPaginationShape,
          kind: z
            .enum(['operation', 'login'])
            .default('operation')
            .describe('日志类型，默认操作审计'),
          keyword: aiKeywordSchema,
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
