import { describe, expect, it } from 'vitest'

import {
  decideWebhookReplay,
  sanitizeWebhookDisplayError,
  WEBHOOK_PROCESSING_ERROR,
  WEBHOOK_PROCESSING_TIMEOUT_ERROR,
  WEBHOOK_REPLAY_ALLOWED_STATUSES,
} from '#shared/webhook-rules'
import {
  WEBHOOK_EVENT_STATUSES,
  WebhookEventDetailSchema,
  WebhookEventSummarySchema,
  type PurgeCacheByPrefixInput,
} from '@verluma/contract'

import {
  OPS_CACHE_NAMESPACE_CATALOG,
  buildCacheKeySafePreview,
  computeCpuUsagePercent,
  computeHitRatePercent,
  nsToRoundedMs,
  resolvePurgeTarget,
  toWebhookEventDetail,
  toWebhookEventSummary,
  type WebhookEventDetailRow,
  type WebhookEventSummaryRow,
} from './logic.ts'

const purgeInput = (overrides: Partial<PurgeCacheByPrefixInput>): PurgeCacheByPrefixInput => ({
  prefix: 'cache:',
  maxKeys: 1_000,
  ...overrides,
})

const unknownPrefix: string = 'unknown:'

const instant = (iso: string) => Temporal.Instant.from(iso)

const baseSummaryRow = (
  overrides: Partial<WebhookEventSummaryRow> = {},
): WebhookEventSummaryRow => ({
  id: '0193a1b2-c3d4-7000-8000-000000000001',
  provider: 'stripe',
  merchantAccount: 'acct_1',
  eventId: 'evt_1',
  status: 'received',
  attempts: 0,
  lastError: null,
  receivedAt: instant('2026-01-01T00:00:00Z'),
  processedAt: null,
  ...overrides,
})

describe('ops logic（缓存清理白名单）', () => {
  it('仅放行 ratelimit / captcha / cache 三个受控前缀', () => {
    expect(resolvePurgeTarget(purgeInput({ prefix: 'ratelimit:' }))).toEqual({
      kind: 'prefix',
      prefix: 'ratelimit:',
    })
    expect(resolvePurgeTarget(purgeInput({ prefix: 'captcha:' }))).toEqual({
      kind: 'prefix',
      prefix: 'captcha:',
    })
    expect(resolvePurgeTarget(purgeInput({ prefix: 'cache:' }))).toEqual({
      kind: 'prefix',
      prefix: 'cache:',
    })
  })

  it('拒绝权限缓存命名空间与未知前缀', () => {
    const authzPrefix: string = 'authz:'
    const authz = resolvePurgeTarget(
      purgeInput({ prefix: authzPrefix as PurgeCacheByPrefixInput['prefix'] }),
    )
    expect(authz.kind).toBe('invalid_target')

    const unknown = resolvePurgeTarget(
      purgeInput({ prefix: unknownPrefix as PurgeCacheByPrefixInput['prefix'] }),
    )
    expect(unknown.kind).toBe('invalid_target')
  })

  it('精确单键必须落在所选前缀之下且不等于前缀本身', () => {
    expect(resolvePurgeTarget(purgeInput({ exactKey: 'ratelimit:foo' })).kind).toBe(
      'invalid_target',
    )
    expect(resolvePurgeTarget(purgeInput({ exactKey: 'cache:' })).kind).toBe('invalid_target')
    expect(resolvePurgeTarget(purgeInput({ prefix: 'cache:', exactKey: 'cache:user:1' }))).toEqual({
      kind: 'exact_key',
      key: 'cache:user:1',
    })
  })

  it('精确单键拒绝通配符、空白、控制字符与权限命名空间', () => {
    for (const token of ['*', '?', '[', ']', ' ', '\t', '\n', '\u0000']) {
      expect(resolvePurgeTarget(purgeInput({ exactKey: `cache:foo${token}bar` })).kind).toBe(
        'invalid_target',
      )
    }
    expect(resolvePurgeTarget(purgeInput({ exactKey: 'cache:authz:principal:v1:u1' })).kind).toBe(
      'invalid_target',
    )
  })

  it('可选子前缀拼接为实际执行前缀并受危险字符约束', () => {
    expect(
      resolvePurgeTarget(purgeInput({ prefix: 'ratelimit:', subPrefix: 'ip:1.2.3.4' })),
    ).toEqual({ kind: 'prefix', prefix: 'ratelimit:ip:1.2.3.4' })
    expect(resolvePurgeTarget(purgeInput({ prefix: 'ratelimit:', subPrefix: 'ip:*' })).kind).toBe(
      'invalid_target',
    )
  })
})

describe('ops logic（命中率）', () => {
  it('缺失统计或总数非正时返回 null', () => {
    expect(computeHitRatePercent(null, 10)).toBeNull()
    expect(computeHitRatePercent(10, null)).toBeNull()
    expect(computeHitRatePercent(null, null)).toBeNull()
    expect(computeHitRatePercent(0, 0)).toBeNull()
    expect(computeHitRatePercent(-1, 1)).toBeNull()
  })

  it('保留 1 位小数并落在 [0, 100]', () => {
    expect(computeHitRatePercent(1, 0)).toBe(100)
    expect(computeHitRatePercent(0, 1)).toBe(0)
    expect(computeHitRatePercent(1, 1)).toBe(50)
    expect(computeHitRatePercent(2, 1)).toBe(66.7)
    expect(computeHitRatePercent(1, 2)).toBe(33.3)
  })
})

describe('ops logic（缓存键脱敏预览）', () => {
  it('按命名空间返回固定语义说明，绝不回显原始值', () => {
    expect(buildCacheKeySafePreview('authz:', 'authz:principal:v1:u1:u1')).toBe(
      '权限主体快照（已脱敏）',
    )
    expect(buildCacheKeySafePreview('ratelimit:', 'ratelimit:ip:1')).toBe('限流滑动窗口计数')
    expect(buildCacheKeySafePreview('captcha:', 'captcha:abc')).toBe('验证码挑战态（已脱敏）')
    expect(buildCacheKeySafePreview('cache:', 'cache:user:1')).toBe('业务只读缓存项')
  })

  it('目录覆盖全部受控命名空间且仅业务缓存可清理', () => {
    expect(Object.keys(OPS_CACHE_NAMESPACE_CATALOG)).toEqual([
      'authz:',
      'ratelimit:',
      'captcha:',
      'cache:',
    ])
    expect(OPS_CACHE_NAMESPACE_CATALOG['authz:'].purgeable).toBe(false)
    expect(OPS_CACHE_NAMESPACE_CATALOG['cache:'].purgeable).toBe(true)
  })
})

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

describe('ops logic（Event Loop 与 CPU 数值边界）', () => {
  it('纳秒转毫秒保留 2 位小数，非法值与负数钳制为 0', () => {
    expect(nsToRoundedMs(0)).toBe(0)
    expect(nsToRoundedMs(1_000_000)).toBe(1)
    expect(nsToRoundedMs(1_234_567)).toBe(1.23)
    expect(nsToRoundedMs(-5)).toBe(0)
    expect(nsToRoundedMs(Number.NaN)).toBe(0)
    expect(nsToRoundedMs(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('CPU 占用率运行时长非正返回 0，否则保留 1 位小数且非负', () => {
    expect(computeCpuUsagePercent(500_000, 500_000, 0)).toBe(0)
    expect(computeCpuUsagePercent(500_000, 500_000, -1)).toBe(0)
    expect(computeCpuUsagePercent(500_000, 500_000, 1)).toBe(100)
    expect(computeCpuUsagePercent(160_000, 40_000, 1)).toBe(20)
    expect(computeCpuUsagePercent(-1, -1, 1)).toBe(0)
  })
})

describe('ops logic（DTO 映射）', () => {
  it('摘要 DTO 仅输出契约字段且时间转 ISO', () => {
    const dto = toWebhookEventSummary(baseSummaryRow())
    expect(Object.keys(dto).sort()).toEqual(Object.keys(WebhookEventSummarySchema.shape).sort())
    expect(dto.receivedAt).toBe('2026-01-01T00:00:00Z')
    expect(dto.processedAt).toBeNull()
  })

  it('详情 DTO 保留 payload 且不泄漏内部列', () => {
    const row: WebhookEventDetailRow = {
      ...baseSummaryRow({
        status: 'failed',
        processedAt: instant('2026-01-02T00:00:00Z'),
        lastError: '验签失败',
      }),
      payload: { id: 'evt_1', amount: 100 },
    }
    const dto = toWebhookEventDetail(row)
    expect(Object.keys(dto).sort()).toEqual(Object.keys(WebhookEventDetailSchema.shape).sort())
    expect(dto.payload).toEqual({ id: 'evt_1', amount: 100 })
    expect(dto.processedAt).toBe('2026-01-02T00:00:00Z')
  })
})
