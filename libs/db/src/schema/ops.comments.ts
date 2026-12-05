import {
  AuditLogSchema,
  ExportJobSchema,
  ImportJobSchema,
  LoginLogSchema,
  WatermarkRecordSchema,
} from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import {
  auditLogs,
  exportJobs,
  idempotencyKeys,
  importJobs,
  loginLogs,
  watermarkRecords,
  webhookEvents,
} from './ops.ts'

export const opsComments = [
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
      receivedAt: '首次验签落库时间（UTC）',
      processingStartedAt: '最近一次抢占开始消费时间（UTC，用于僵尸任务超时判定）',
      processedAt: '最终消费完成时间（UTC）',
    },
  }),

  describeTable(idempotencyKeys, {
    table: '写操作 Idempotency-Key 三态幂等表',
    columns: {
      id: baseColumnComments.id,
      scope: '隔离维度（用户 + 路由）',
      key: '客户端传入的幂等键',
      requestHash: '请求体 SHA-256 指纹',
      status: '三态状态（in_flight / succeeded / failed）',
      leaseToken: '当前 in_flight 租约令牌（每次抢占生成唯一 UUID，防止过期旧请求盲写覆写新请求）',
      responseStatus: '缓存的成功 HTTP 状态码',
      responseHeaders: '缓存的响应头',
      responseBody: '缓存的响应体',
      expiresAt: '幂等记录过期时间（默认 24h TTL）',
      createdAt: baseColumnComments.createdAt,
      updatedAt: baseColumnComments.updatedAt,
    },
  }),

  describeTable(auditLogs, {
    table: '关键操作审计日志表（含变更前后快照）',
    columns: {
      ...extractSchemaComments(AuditLogSchema),
    },
  }),

  describeTable(exportJobs, {
    table: '异步数据导出任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ExportJobSchema),
    },
  }),

  describeTable(loginLogs, {
    table: '登录安全日志表（登录、禁用、锁定与会话撤销事件）',
    columns: {
      ...extractSchemaComments(LoginLogSchema),
    },
  }),

  describeTable(importJobs, {
    table: '异步数据导入任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ImportJobSchema),
    },
  }),

  describeTable(watermarkRecords, {
    table: '水印签发与泄漏溯源记录表（映射追踪码、4 字节盲水印载荷与操作者上下文）',
    columns: {
      ...extractSchemaComments(WatermarkRecordSchema),
    },
  }),
] as const
