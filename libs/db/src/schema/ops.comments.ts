import { AuditLogSchema, ExportJobSchema, ImportJobSchema, LoginLogSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import {
  auditLogs,
  exportJobs,
  idempotencyKeys,
  importJobs,
  loginLogs,
  webhookEventDedups,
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

  describeTable(webhookEventDedups, {
    table: '第三方 Webhook 持久去重墓碑表（清理过期载荷后保留上游三元组去重依据）',
    columns: {
      provider: '回调渠道标识',
      merchantAccount: '商户账号标识',
      eventId: '服务商侧全局事件 ID',
      receivedAt: '首次验签落库时间（UTC）',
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
      aiExecutionIds: '触发本条业务审计的 AI 工具执行单 ID 快照（AI 会话清理后仍保留归档追溯）',
    },
  }),

  describeTable(exportJobs, {
    table: '异步数据导出任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ExportJobSchema),
      source: '导出任务调用来源（admin / a2a）',
      scopeEnforced: '产物生成时是否已冻结数据范围快照（供下载阶段校验数据范围漂移）',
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
      sourceResourceId: '关联的导入源文件资源 ID（源文件清理删除后置空）',
      sourceEtag: '创建任务预检时绑定的源文件 ETag（Worker 读取时强校验防替换）',
      sourceVersionId: '创建任务预检时绑定的 S3 对象 VersionId（可选不可变版本标识）',
    },
  }),
] as const
