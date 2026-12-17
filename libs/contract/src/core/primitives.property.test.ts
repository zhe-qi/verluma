import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  UuidSchema,
  UuidV7Schema,
  DecimalAmountSchema,
  centsToDecimal,
  decimalToCents,
  escapeLike,
  hasProvidedField,
  pickProvidedPatch,
} from './primitives.ts'

const safeCentsArbitrary = fc.integer({
  min: -Number.MAX_SAFE_INTEGER,
  max: Number.MAX_SAFE_INTEGER,
})

const ESCAPED_LIKE_PATTERN = /^(?:[^\\%_]|\\\\|\\%|\\_)*$/

const PATCH_FIELDS = ['name', 'description'] as const

const patchSourceArbitrary = fc.dictionary(
  fc.constantFrom(...PATCH_FIELDS),
  fc.oneof(fc.string(), fc.constant(null), fc.constant(undefined)),
)

describe('primitives（property-based）', () => {
  it('UUIDv7 任意大小写组合都解析为同一小写 ID', async () => {
    await fc.assert(
      fc.property(
        fc.uuid({ version: 7 }),
        fc.array(fc.boolean(), { minLength: 36, maxLength: 36 }),
        (id, mask) => {
          const mixed = Array.from(id, (char, index) =>
            mask[index] ? char.toUpperCase() : char,
          ).join('')
          expect(UuidSchema.parse(mixed)).toBe(id)
          expect(UuidV7Schema.parse(mixed)).toBe(id)
        },
      ),
    )
  })

  it('金额分与十进制字符串双向无损转换，并始终产出合法 DecimalAmount', async () => {
    await fc.assert(
      fc.property(safeCentsArbitrary, (cents) => {
        const decimal = centsToDecimal(cents)
        expect(DecimalAmountSchema.safeParse(decimal).success).toBe(true)
        expect(decimalToCents(decimal)).toBe(cents === 0 ? 0 : cents)
      }),
    )
  })

  it('escapeLike 对任意字符串都不会留下未转义的 LIKE 通配符或反斜杠', async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        expect(escapeLike(input)).toMatch(ESCAPED_LIKE_PATTERN)
      }),
    )
  })

  it('PATCH 白名单只挑显式提供的字段，undefined 丢弃、null 保留', async () => {
    await fc.assert(
      fc.property(patchSourceArbitrary, (source) => {
        const provided = PATCH_FIELDS.filter((field) => source[field] !== undefined)
        const expected = Object.fromEntries(provided.map((field) => [field, source[field]]))

        expect(hasProvidedField(source, PATCH_FIELDS)).toBe(provided.length > 0)
        expect(pickProvidedPatch(source, PATCH_FIELDS)).toEqual(expected)
        expect(Object.keys(pickProvidedPatch(source, PATCH_FIELDS))).toEqual(provided)
      }),
    )
  })
})
