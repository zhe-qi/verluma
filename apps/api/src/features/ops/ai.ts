import { z } from 'zod'

import {
  aiKeywordSchema,
  aiPaginationShape,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { ListWebhookEventsInputSchema } from '@verluma/contract'

import { getCacheOverview, getRuntimeStatus, listWebhookEvents } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      { pathname: '/system/ops-monitor', title: '运行与缓存监控', permission: 'ops:read' },
      {
        pathname: '/system/webhooks',
        title: 'Webhook 回调',
        permission: 'ops:read',
        search: ['keyword'],
        observedFilters: ['provider', 'status'],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'queryOpsStatus',
        description: '查询运行态、缓存概览或 Webhook 事件',
        shape: {
          ...aiPaginationShape,
          kind: z
            .enum(['runtime', 'cache', 'webhooks'])
            .default('runtime')
            .describe('运维查询类型'),
          keyword: aiKeywordSchema,
        },
        required: 'ops:read',
        projectCardArgs: ({ kind }) => (kind === 'webhooks' ? { kind } : null),
        modelFields: [
          'id',
          'provider',
          'eventType',
          'status',
          'receivedAt',
          'processedAt',
          'attempts',
          'mode',
          'connected',
          'totalKeys',
          'memory',
          'cpu',
          'sse',
          'hitRatePercent',
          'createdAt',
        ],
        execute: ({ kind, ...input }) => {
          const read = {
            runtime: getRuntimeStatus,
            cache: getCacheOverview,
            webhooks: () => listWebhookEvents(ListWebhookEventsInputSchema.parse(input)),
          }
          return read[kind]()
        },
      }),
    ],
  }
}
