import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseRetentionDays } from './logic.ts'

const RETENTION_MIN = 7
const RETENTION_MAX = 3_650
const DEFAULT_FALLBACK = 90

const clamp = (days: number): number => Math.min(RETENTION_MAX, Math.max(RETENTION_MIN, days))

describe('audit-logs logic（property-based）', () => {
  it('0、负数、浮点、十六进制、科学计数法与乱码恒回退 fallback，绝不夹取成 7 天', () => {
    const invalidRawArb = fc.oneof(
      fc.constantFrom('0', '00', '-1', '-3650', '12.5', '1e3', '0x10', '+7', '   ', '', 'abc'),
      fc.stringMatching(/^[^0-9]+$/),
      fc.stringMatching(/^-\d+$/),
      fc.stringMatching(/^\d+\.\d+$/),
    )
    fc.assert(
      fc.property(invalidRawArb, (raw) => {
        expect(parseRetentionDays(raw)).toBe(DEFAULT_FALLBACK)
        expect(parseRetentionDays(raw, 180)).toBe(180)
      }),
      // 避免 `^\d+\.\d+$` 与常量集合重复导致无意义用例过多
      { numRuns: 300 },
    )
  })

  it('正十进制整数恒被夹取到 [7, 3650]', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (days) => {
        expect(parseRetentionDays(String(days))).toBe(clamp(days))
      }),
    )
  })

  it('任意字符串在默认回退值下输出恒落在 [7, 3650]', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const result = parseRetentionDays(raw)
        expect(result).toBeGreaterThanOrEqual(RETENTION_MIN)
        expect(result).toBeLessThanOrEqual(RETENTION_MAX)
      }),
    )
  })

  it('边界值与前后空白按十进制语义解析', () => {
    expect(parseRetentionDays('6')).toBe(RETENTION_MIN)
    expect(parseRetentionDays('7')).toBe(RETENTION_MIN)
    expect(parseRetentionDays('3650')).toBe(RETENTION_MAX)
    expect(parseRetentionDays('3651')).toBe(RETENTION_MAX)
    expect(parseRetentionDays(' 30 ')).toBe(30)
    expect(parseRetentionDays('\t90\n')).toBe(90)
  })
})
