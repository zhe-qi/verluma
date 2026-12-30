import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { webhookEventDedups, webhookEvents } from './webhooks.ts'

export const webhooksComments = [
  describeTable(webhookEvents, {
    table: '第三方 Webhook 验签落库与幂等去重表',
    columns: {
      id: baseColumnComments.id,
      provider: '回调渠道标识（与 /webhooks/:provider 路径段一致）',
      merchantAccount: '商户账号标识',
      eventId: '服务商侧全局事件 ID',
      payload: '验签通过后的原始事件载荷',
      status: '消费处理状态',
      attempts: '累计投递/重试次数',
      lastError: '最近一次消费失败原因',
      failureRetryable: '本次失败是否允许自动重试，仅失败状态下的明确许可生效',
      receivedAt: '首次验签落库时间（UTC）',
      processingStartedAt: '最近一次抢占开始消费时间（UTC，用于僵尸任务超时判定）',
      processedAt: '最终消费完成时间（UTC）',
    },
  }),

  describeTable(webhookEventDedups, {
    table: '第三方 Webhook 持久去重墓碑表（清理过期载荷后保留上游三元组去重依据）',
    columns: {
      provider: '回调渠道标识',
      merchantAccount: '商户账号标识',
      eventId: '服务商侧全局事件 ID',
      receivedAt: '首次验签落库时间（UTC）',
    },
  }),
] as const
