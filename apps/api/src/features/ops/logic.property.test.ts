import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { decideWebhookReplay } from '#shared/webhook-rules'
import { WEBHOOK_EVENT_STATUSES } from '@verluma/contract'

import {
  computeCpuUsagePercent,
  computeHitRatePercent,
  nsToRoundedMs,
  resolvePurgeTarget,
} from './logic.ts'

const allowedPrefixArb = fc.constantFrom(
  'cache:' as const,
  'captcha:' as const,
  'ratelimit:' as const,
)

const dangerousTokenArb = fc.constantFrom('*', '?', '[', ']', ' ', '\t', '\n', '\u0000')

const statusArb = fc.constantFrom(...WEBHOOK_EVENT_STATUSES)

const countArb = fc.option(fc.nat({ max: 1_000_000_000 }), { nil: null })

describe('ops logic（property-based）', () => {
  it('任何包含通配符/空白/控制字符的精确单键永远被拒绝', () => {
    fc.assert(
      fc.property(allowedPrefixArb, fc.string(), dangerousTokenArb, (prefix, middle, token) => {
        const decision = resolvePurgeTarget({
          prefix,
          // 尾部补非空白哨兵，避免 trim 恰好抹掉位于末尾的空白危险字符
          exactKey: `${prefix}${middle}${token}end`,
          maxKeys: 100,
        })
        expect(decision.kind).toBe('invalid_target')
      }),
    )
  })

  it('任何以权限命名空间开头的精确单键永远被拒绝', () => {
    fc.assert(
      fc.property(allowedPrefixArb, fc.string(), (prefix, middle) => {
        const decision = resolvePurgeTarget({
          prefix,
          exactKey: `${prefix}authz:${middle}`,
          maxKeys: 100,
        })
        expect(decision.kind).toBe('invalid_target')
      }),
    )
  })

  it('任何不以所选前缀开头的精确单键永远被拒绝', () => {
    const otherKeyArb = fc
      .stringMatching(/^[A-Za-z][A-Za-z0-9:._/-]*$/)
      .map((suffix) => `other:${suffix}`)
    fc.assert(
      fc.property(allowedPrefixArb, otherKeyArb, (prefix, exactKey) => {
        const decision = resolvePurgeTarget({ prefix, exactKey, maxKeys: 100 })
        expect(decision.kind).toBe('invalid_target')
      }),
    )
  })

  it('权限缓存前缀与未知前缀永远返回 invalid_target', () => {
    const authzPrefix: string = 'authz:'
    const authzDecision = resolvePurgeTarget({
      prefix: authzPrefix as 'cache:',
      maxKeys: 100,
    })
    expect(authzDecision.kind).toBe('invalid_target')
    const unknownPrefix: string = 'unknown:'
    const unknownDecision = resolvePurgeTarget({
      prefix: unknownPrefix as 'cache:',
      maxKeys: 100,
    })
    expect(unknownDecision.kind).toBe('invalid_target')
  })

  it('命中率恒为 null 或落在 [0, 100]', () => {
    fc.assert(
      fc.property(countArb, countArb, (hits, misses) => {
        const rate = computeHitRatePercent(hits, misses)
        if (rate === null) {
          return
        }
        expect(rate).toBeGreaterThanOrEqual(0)
        expect(rate).toBeLessThanOrEqual(100)
      }),
    )
  })

  it('Event Loop 毫秒数恒为非负有限值', () => {
    const nsArb = fc.oneof(
      fc.double({ min: -1e18, max: 1e18, noNaN: true }),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
    )
    fc.assert(
      fc.property(nsArb, (ns) => {
        const ms = nsToRoundedMs(ns)
        expect(Number.isFinite(ms)).toBe(true)
        expect(ms).toBeGreaterThanOrEqual(0)
      }),
    )
  })

  it('CPU 占用率恒为非负有限值', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e15, max: 1e15, noNaN: true }),
        fc.double({ min: -1e15, max: 1e15, noNaN: true }),
        fc.double({ min: -1e6, max: 1e6, noNaN: true }),
        (userMicros, systemMicros, uptimeSeconds) => {
          const percent = computeCpuUsagePercent(userMicros, systemMicros, uptimeSeconds)
          expect(Number.isFinite(percent)).toBe(true)
          expect(percent).toBeGreaterThanOrEqual(0)
        },
      ),
    )
  })

  it('Webhook 重放状态机与允许白名单完全一致', () => {
    fc.assert(
      fc.property(statusArb, (status) => {
        const decision = decideWebhookReplay(status)
        const allowed = status === 'received' || status === 'failed'
        expect(decision.kind).toBe(allowed ? 'allow' : 'conflict')
      }),
    )
  })
})
