import { describe, expect, it } from 'vitest'

import {
  decideWebhookReplay,
  sanitizeWebhookDisplayError,
  WEBHOOK_PROCESSING_ERROR,
  WEBHOOK_PROCESSING_TIMEOUT_ERROR,
  WEBHOOK_REPLAY_ALLOWED_STATUSES,
} from '#shared/webhook-rules'
import { WEBHOOK_EVENT_STATUSES } from '@verluma/contract/enums'
describe('Webhook 共享规则', () => {
  it('仅保留已知业务错误码和安全摘要', () => {
    expect(sanitizeWebhookDisplayError('[INTERNAL_SERVER_ERROR] 业务处理失败')).toBe(
      '[INTERNAL_SERVER_ERROR] 业务处理失败',
    )
    expect(sanitizeWebhookDisplayError('[UNKNOWN_CODE] 业务处理失败')).toBe(
      WEBHOOK_PROCESSING_ERROR,
    )
    expect(sanitizeWebhookDisplayError('原始诊断信息')).toBe(WEBHOOK_PROCESSING_ERROR)
    expect(sanitizeWebhookDisplayError(WEBHOOK_PROCESSING_TIMEOUT_ERROR)).toBe(
      WEBHOOK_PROCESSING_TIMEOUT_ERROR,
    )
    expect(sanitizeWebhookDisplayError(null)).toBeNull()
  })
  it('仅 received / failed 允许重放', () => {
    expect(WEBHOOK_REPLAY_ALLOWED_STATUSES).toEqual(['failed', 'received'])
    expect(decideWebhookReplay('received')).toEqual({ kind: 'allow' })
    expect(decideWebhookReplay('failed')).toEqual({ kind: 'allow' })
  })

  it('processing / processed 返回携带现状的冲突', () => {
    expect(decideWebhookReplay('processing')).toEqual({
      kind: 'conflict',
      currentStatus: 'processing',
    })
    expect(decideWebhookReplay('processed')).toEqual({
      kind: 'conflict',
      currentStatus: 'processed',
    })
  })

  it('4 种状态穷举且与允许白名单一致', () => {
    for (const status of WEBHOOK_EVENT_STATUSES) {
      const decision = decideWebhookReplay(status)
      const allowed = (WEBHOOK_REPLAY_ALLOWED_STATUSES as readonly string[]).includes(status)
      expect(decision.kind).toBe(allowed ? 'allow' : 'conflict')
    }
  })
})
