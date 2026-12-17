import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseRetentionDays } from './logic.ts'

describe('audit-logs logic（property-based）', () => {
  it('区间内的十进制整数按原值解析，包括前导零', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 7, max: 3650 }), fc.nat(8), (days, zeros) => {
        const value = '0'.repeat(zeros) + String(days)
        expect(parseRetentionDays({ value, valueType: 'number' })).toBe(days)
      }),
    )
  })

  it('仅符合格式、类型和范围的配置可以产生保留天数', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.integer({ min: -100, max: 8000 }).map(String)),
        fc.constantFrom(...(['number', 'string', 'boolean', 'json'] as const)),
        (value, valueType) => {
          const days = Number(value)
          const valid =
            valueType === 'number' &&
            value.length > 0 &&
            !/[^0-9]/.test(value) &&
            days >= 7 &&
            days <= 3650
          expect(parseRetentionDays({ value, valueType })).toBe(valid ? days : null)
        },
      ),
    )
  })
})
