import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { idempotencyKeys } from './idempotency.ts'

export const idempotencyComments = [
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
] as const
