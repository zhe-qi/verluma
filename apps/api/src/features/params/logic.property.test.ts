import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { isValidParamValueForType, toClientParam, toParam } from './logic.ts'

const PARAM_VALUE_TYPES = ['string', 'number', 'boolean', 'json'] as const

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const paramRowArbitrary = fc.record({
  id: fc.uuid(),
  key: fc.stringMatching(/^[a-z][a-z0-9._:-]{0,31}$/),
  name: fc.string(),
  value: fc.string(),
  valueType: fc.constantFrom(...PARAM_VALUE_TYPES),
  description: fc.option(fc.string(), { nil: null }),
  isPublic: fc.boolean(),
  isReadonly: fc.boolean(),
  createdAt: instantArbitrary,
  updatedAt: instantArbitrary,
})

function expectedValidity(value: string, valueType: (typeof PARAM_VALUE_TYPES)[number]): boolean {
  if (valueType === 'string') {
    return true
  }
  if (valueType === 'number') {
    return value.trim().length > 0 && Number.isFinite(Number(value))
  }
  if (valueType === 'boolean') {
    return value === 'true' || value === 'false'
  }
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}

describe('params logic（property-based）', () => {
  it('isValidParamValueForType 与四种 valueType 的独立判定逐值一致', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }),
        fc.constantFrom(...PARAM_VALUE_TYPES),
        (value, valueType) => {
          expect(isValidParamValueForType(value, valueType)).toBe(
            expectedValidity(value, valueType),
          )
        },
      ),
    )
  })

  it('toParam 完整投影字段并把 Temporal 转 ISO 字符串', async () => {
    await fc.assert(
      fc.property(paramRowArbitrary, (row) => {
        expect(toParam(row)).toEqual({
          ...row,
          createdAt: row.createdAt.toString(),
          updatedAt: row.updatedAt.toString(),
        })
      }),
    )
  })

  it('toClientParam 只暴露 key / value / valueType 三个字段', async () => {
    await fc.assert(
      fc.property(paramRowArbitrary, (row) => {
        expect(toClientParam(row)).toEqual({
          key: row.key,
          value: row.value,
          valueType: row.valueType,
        })
      }),
    )
  })
})
