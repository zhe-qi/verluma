import { z } from 'zod'

import { defineReadTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { ListWebhookEventsInputSchema } from '@verluma/contract'

import { getCacheOverview, getRuntimeStatus, listWebhookEvents } from './service.ts'

export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      { pathname: '/system/ops-monitor', title: '运行与缓存监控', permission: 'ops:read' },
      { pathname: '/system/webhooks', title: 'Webhook 回调', permission: 'ops:read' },
    ],
    readTools: [
      defineReadTool({
        name: 'queryOpsStatus',
        description: '查询运行态、缓存概览或 Webhook 事件',
        shape: {
          page: z.int().min(1).default(1).describe('页码，默认 1'),
          pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
          kind: z
            .enum(['runtime', 'cache', 'webhooks'])
            .default('runtime')
            .describe('运维查询类型'),
          keyword: z.string().trim().max(100).optional().describe('搜索关键词'),
        },
        required: 'ops:read',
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
