import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  AllowedActionsSchema,
  BigIntStringSchema,
  CentsSchema,
  CodeKeySchema,
  DecimalAmountSchema,
  EmailSchema,
  IsoDateRangeSchema,
  IsoDateSchema,
  IsoDateTimeRangeSchema,
  IsoDateTimeSchema,
  NonNegativeCentsSchema,
  NonNegativeDecimalAmountSchema,
  NonNegativeNumericDecimalSchema,
  NumericDecimalSchema,
  PasswordSchema,
  PositiveCentsSchema,
  UnsignedBigIntStringSchema,
  UsernameSchema,
  UuidSchema,
  UuidV7Schema,
  centsToDecimal,
  compareIsoDateTimes,
  decimalToCents,
  escapeLike,
  hasProvidedField,
  nullableField,
  nullablePatchField,
  patchField,
  pickProvidedPatch,
} from './primitives.ts'

describe('primitives', () => {
  it('UUID 与 UUIDv7 规范化大小写并保留 JSON Schema 的 UUID 格式', () => {
    const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c'
    for (const schema of [UuidSchema, UuidV7Schema]) {
      expect(schema.parse(id.toUpperCase())).toBe(id)
      expect(schema.parse(id.replace('b4e', 'B4e'))).toBe(id)
      expect(z.toJSONSchema(schema)).toMatchObject({ type: 'string', format: 'uuid' })
    }
  })

  describe('新设密码的字符与规范化边界', () => {
    it('允许首尾空格和长度边界，按 Unicode 码点检查最短长度', () => {
      for (const value of [
        ' 五月的清晨沿着河岸慢慢散步 ',
        '🌲'.repeat(14) + '木',
        '松竹'.repeat(64),
      ]) {
        expect(PasswordSchema.parse(value)).toBe(value)
      }
      for (const value of [
        '🌲'.repeat(13) + '木',
        '松竹'.repeat(64) + '林',
        'e\u0301'.repeat(7) + '月',
      ]) {
        expect(PasswordSchema.safeParse(value).success).toBe(false)
      }
    })

    it('长度不足时只报告一次最短长度错误，兼容字符折叠后同样适用', () => {
      for (const value of ['短'.repeat(14), 'e\u0301'.repeat(8)]) {
        expect(PasswordSchema.safeParse(value)).toMatchObject({
          success: false,
          error: {
            issues: [
              {
                code: 'too_small',
                minimum: 15,
                inclusive: true,
                origin: 'string',
                message: expect.stringContaining('15'),
              },
            ],
          },
        })
      }
    })

    it('拒绝不完整字符、规范化后的公开示例、单字符重复和循环序列', () => {
      for (const value of [
        '松竹'.repeat(8) + '\ud800',
        'ＰＡＳＳＷＯＲＤpassword',
        '山'.repeat(15),
        '山'.repeat(128),
        '123456789012345',
        'QWERTYqwertyqwe',
      ]) {
        expect(PasswordSchema.safeParse(value).success).toBe(false)
      }
    })
  })

  describe('money amounts (cents, 2-decimal, numeric(18,6)) & bigint strings', () => {
    it('validates safe integer cents schemas', () => {
      expect(CentsSchema.parse(0)).toBe(0)
      expect(CentsSchema.parse(-1250)).toBe(-1250)
      expect(NonNegativeCentsSchema.parse(0)).toBe(0)
      expect(PositiveCentsSchema.parse(1)).toBe(1)

      expect(CentsSchema.safeParse(12.5).success).toBe(false)
      expect(NonNegativeCentsSchema.safeParse(-1).success).toBe(false)
      expect(PositiveCentsSchema.safeParse(0).success).toBe(false)
    })

    it('validates exact decimal strings up to 2 decimal places', () => {
      expect(DecimalAmountSchema.parse('0')).toBe('0')
      expect(DecimalAmountSchema.parse('0.5')).toBe('0.5')
      expect(DecimalAmountSchema.parse('1234.56')).toBe('1234.56')
      expect(DecimalAmountSchema.parse('-0.05')).toBe('-0.05')
      expect(NonNegativeDecimalAmountSchema.parse('99.90')).toBe('99.90')

      expect(DecimalAmountSchema.safeParse('01.20').success).toBe(false)
      expect(DecimalAmountSchema.safeParse('12.345').success).toBe(false)
      expect(DecimalAmountSchema.safeParse('12.').success).toBe(false)
      expect(NonNegativeDecimalAmountSchema.safeParse('-1.00').success).toBe(false)
    })

    it('validates numeric(18, 6) decimal strings', () => {
      expect(NumericDecimalSchema.parse('0')).toBe('0')
      expect(NumericDecimalSchema.parse('999999999999.123456')).toBe('999999999999.123456')
      expect(NumericDecimalSchema.parse('-0.000001')).toBe('-0.000001')
      expect(NonNegativeNumericDecimalSchema.parse('123.456789')).toBe('123.456789')

      expect(NumericDecimalSchema.safeParse('1000000000000.000001').success).toBe(false)
      expect(NumericDecimalSchema.safeParse('1.1234567').success).toBe(false)
      expect(NonNegativeNumericDecimalSchema.safeParse('-0.1').success).toBe(false)
    })

    it('validates base-10 bigint string schemas', () => {
      expect(BigIntStringSchema.parse('0')).toBe('0')
      expect(BigIntStringSchema.parse('9223372036854775807')).toBe('9223372036854775807')
      expect(BigIntStringSchema.parse('-9223372036854775808')).toBe('-9223372036854775808')
      expect(UnsignedBigIntStringSchema.parse('18446744073709551615')).toBe('18446744073709551615')

      expect(UnsignedBigIntStringSchema.parse('0')).toBe('0')
      expect(BigIntStringSchema.safeParse('-9223372036854775809').success).toBe(false)
      expect(BigIntStringSchema.safeParse('9223372036854775808').success).toBe(false)
      expect(UnsignedBigIntStringSchema.safeParse('18446744073709551616').success).toBe(false)
      expect(UnsignedBigIntStringSchema.safeParse('12.34').success).toBe(false)
      expect(BigIntStringSchema.safeParse('0123').success).toBe(false)
      expect(BigIntStringSchema.safeParse('12.34').success).toBe(false)
      expect(UnsignedBigIntStringSchema.safeParse('-1').success).toBe(false)
    })

    it('converts between cents and decimal strings without floating-point drift', () => {
      const cases: readonly [number, string][] = [
        [0, '0.00'],
        [5, '0.05'],
        [-5, '-0.05'],
        [100, '1.00'],
        [1999, '19.99'],
        [-123456, '-1234.56'],
        [100000099, '1000000.99'],
        [Number.MAX_SAFE_INTEGER, '90071992547409.91'],
        [Number.MIN_SAFE_INTEGER, '-90071992547409.91'],
      ]

      for (const [cents, decimal] of cases) {
        expect(centsToDecimal(cents)).toBe(decimal)
        expect(decimalToCents(decimal)).toBe(cents)
      }

      expect(decimalToCents('10')).toBe(1000)
      expect(decimalToCents('10.5')).toBe(1050)
      expect(decimalToCents('-0.00')).toBe(0)
      expect(Object.is(decimalToCents('-0.00'), 0)).toBe(true)

      for (const cents of [Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
        expect(() => centsToDecimal(cents)).toThrow(/安全整数/)
      }
      expect(() => centsToDecimal(1.5)).toThrow(RangeError)
      expect(() => decimalToCents('90071992547409.92')).toThrow(RangeError)
      expect(() => decimalToCents('-90071992547409.92')).toThrow(RangeError)
      expect(() => decimalToCents('12.345')).toThrow(RangeError)
    })
  })

  describe('ISO date, datetime & half-open [start, end) ranges', () => {
    it('日期和时间戳都允许单独给出起点或终点', () => {
      for (const key of ['start', 'end']) {
        expect(IsoDateRangeSchema.safeParse({ [key]: '2026-01-01' }).success).toBe(true)
        expect(IsoDateTimeRangeSchema.safeParse({ [key]: '2026-01-01T00:00:00Z' }).success).toBe(
          true,
        )
      }
    })

    it('keeps ISO datetime as pure JSON string and requires timezone offset', () => {
      const utc = IsoDateTimeSchema.parse('2026-11-25T06:30:00Z')
      const offset = IsoDateTimeSchema.parse('2026-11-25T14:30:00+08:00')

      expect(typeof utc).toBe('string')
      expect(typeof offset).toBe('string')
      expect(utc).toBe('2026-11-25T06:30:00Z')
      expect(IsoDateTimeSchema.safeParse('2026-11-25T14:30:00').success).toBe(false)
    })

    it('validates ISO calendar dates', () => {
      expect(IsoDateSchema.parse('2026-11-25')).toBe('2026-11-25')
      expect(IsoDateSchema.safeParse('2026-02-30').success).toBe(false)
      expect(IsoDateSchema.safeParse('2026/11/25').success).toBe(false)
    })

    it.each([true, false])('按实际时刻比较不同偏移的纳秒边界（原生 Temporal：%s）', (native) => {
      if (!native) {
        vi.stubGlobal('Temporal', undefined)
      }
      try {
        expect(
          compareIsoDateTimes('2026-01-01T00:00:00.1Z', '2026-01-01T08:00:00.100000000+08:00'),
        ).toBe(0)
        expect(
          compareIsoDateTimes('2026-01-01T00:00:00.1Z', '2026-01-01T00:00:00.099999999Z'),
        ).toBe(1)
        const start = '1969-12-31T23:59:59.999999998Z'
        const end = '1970-01-01T07:59:59.999999999+08:00'
        expect(IsoDateTimeRangeSchema.safeParse({ start, end }).success).toBe(true)
        expect(IsoDateTimeRangeSchema.safeParse({ start: end, end: start }).success).toBe(false)
        expect(
          IsoDateTimeRangeSchema.safeParse({ start: end, end: '1970-01-01T00:00:00Z' }).success,
        ).toBe(true)
        expect(
          IsoDateTimeRangeSchema.safeParse({ start: '2026-11-25T00:00:00.1234567891Z' }).success,
        ).toBe(false)
        expect(IsoDateTimeRangeSchema.safeParse({ start: '无效', end }).success).toBe(false)
      } finally {
        if (!native) {
          vi.unstubAllGlobals()
        }
      }
    })

    it('enforces half-open [start, end) ordering on datetime and date ranges', () => {
      expect(
        IsoDateTimeRangeSchema.parse({
          start: '2026-11-25T00:00:00Z',
          end: '2026-11-26T00:00:00Z',
        }),
      ).toEqual({
        start: '2026-11-25T00:00:00Z',
        end: '2026-11-26T00:00:00Z',
      })
      // Same instant across different offsets is rejected since start must be strictly < end
      expect(
        IsoDateTimeRangeSchema.safeParse({
          start: '2026-11-25T00:00:00Z',
          end: '2026-11-25T08:00:00+08:00',
        }).success,
      ).toBe(false)
      expect(
        IsoDateTimeRangeSchema.safeParse({
          start: '2026-11-26T00:00:00Z',
          end: '2026-11-25T00:00:00Z',
        }).success,
      ).toBe(false)
      expect(IsoDateTimeRangeSchema.safeParse({ start: '2026-11-25T00:00:00Z' }).success).toBe(true)

      expect(IsoDateRangeSchema.parse({ start: '2026-11-25', end: '2026-11-26' })).toEqual({
        start: '2026-11-25',
        end: '2026-11-26',
      })
      expect(IsoDateRangeSchema.safeParse({ start: '2026-11-25', end: '2026-11-25' }).success).toBe(
        false,
      )
      expect(IsoDateRangeSchema.safeParse({ start: '2026-11-26', end: '2026-11-25' }).success).toBe(
        false,
      )
    })
  })

  describe('normalized EmailSchema, UsernameSchema, CodeKeySchema & UUIDs', () => {
    it('trims and lowercases EmailSchema', () => {
      expect(EmailSchema.parse('  Alice.Smith@Example.COM  ')).toBe('alice.smith@example.com')
      expect(EmailSchema.safeParse('not-an-email').success).toBe(false)
    })

    it('trims and lowercases UsernameSchema and enforces format', () => {
      expect(UsernameSchema.parse('  Alice_01  ')).toBe('alice_01')
      expect(UsernameSchema.parse('bob.dev-2')).toBe('bob.dev-2')
      expect(UsernameSchema.safeParse('ab').success).toBe(false)
      expect(UsernameSchema.safeParse('_alice').success).toBe(false)
      expect(UsernameSchema.safeParse('alice_').success).toBe(false)
      expect(UsernameSchema.safeParse('alice smith').success).toBe(false)
    })

    it('validates CodeKeySchema, AllowedActionsSchema, and UUID schemas', () => {
      expect(CodeKeySchema.parse('  sys.site_title:v1  ')).toBe('sys.site_title:v1')
      expect(CodeKeySchema.safeParse('-invalid').success).toBe(false)
      expect(AllowedActionsSchema.parse(['dict:read', 'dict:write'])).toEqual([
        'dict:read',
        'dict:write',
      ])
      expect(UuidSchema.parse('0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c')).toBe(
        '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c',
      )
      expect(UuidV7Schema.parse('0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c')).toBe(
        '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c',
      )
    })
  })

  describe('escapeLike', () => {
    it('escapes backslash, percent, and underscore characters', () => {
      expect(escapeLike('100%_off\\deal')).toBe('100\\%\\_off\\\\deal')
      expect(escapeLike('plain text')).toBe('plain text')
    })
  })

  describe('PATCH undefined vs null helpers', () => {
    const PATCH_FIELDS = ['name', 'description'] as const

    it('PATCH 漏传和显式 undefined 均不应用内层默认值，显式 null 仍可清空', () => {
      const field = z.string().min(1).default('默认').meta({ description: '说明' })
      const schema = z.object({ a: patchField(field), b: nullablePatchField(field) })
      expect(schema.parse({})).toStrictEqual({})
      expect(schema.parse({ a: undefined, b: undefined })).toStrictEqual({
        a: undefined,
        b: undefined,
      })
      expect(schema.parse({ a: '值', b: null })).toStrictEqual({ a: '值', b: null })
      expect(schema.safeParse({ a: null }).success).toBe(false)
      expect(schema.safeParse({ b: '' }).success).toBe(false)
      expect(schema.shape.b.meta()?.description).toBe('说明')
      expect(() => z.toJSONSchema(schema)).not.toThrow()
    })

    it('distinguishes omitted (undefined) from explicit null clear', () => {
      const schema = z.object({
        name: patchField(z.string().min(1)),
        description: nullablePatchField(z.string().max(100)),
      })

      const omitted = schema.parse({})
      expect(omitted.name).toBeUndefined()
      expect(omitted.description).toBeUndefined()
      expect(hasProvidedField(omitted, PATCH_FIELDS)).toBe(false)
      expect(pickProvidedPatch(omitted)).toEqual({})

      const cleared = schema.parse({ description: null })
      expect(cleared.name).toBeUndefined()
      expect(cleared.description).toBeNull()
      expect(hasProvidedField(cleared, PATCH_FIELDS)).toBe(true)
      expect(pickProvidedPatch(cleared)).toEqual({ description: null })

      expect(schema.safeParse({ name: null }).success).toBe(false)
    })

    it('picks only whitelisted fields so non-column keys never reach the SET clause', () => {
      const input = { id: 'role-uuid', name: '新名字', description: undefined }
      const patch = pickProvidedPatch(input, PATCH_FIELDS)
      expect(patch).toStrictEqual({ name: '新名字' })
      expect(Object.keys(patch)).toEqual(['name'])
    })

    it('preserves inner .meta() descriptions through nullableField, patchField, and nullablePatchField', () => {
      const base = z.string().max(100).meta({ description: '字段中文说明' })
      expect(nullableField(base).meta()).toEqual({ description: '字段中文说明' })
      expect(patchField(base).meta()).toEqual({ description: '字段中文说明' })
      expect(nullablePatchField(base).meta()).toEqual({ description: '字段中文说明' })
    })
  })

  describe('pure JSON Schema compatibility', () => {
    it('converts all primitive schemas to JSON Schema cleanly', () => {
      const schemas = [
        UuidSchema,
        CentsSchema,
        DecimalAmountSchema,
        NumericDecimalSchema,
        BigIntStringSchema,
        UnsignedBigIntStringSchema,
        IsoDateTimeSchema,
        IsoDateSchema,
        IsoDateTimeRangeSchema,
        IsoDateRangeSchema,
        EmailSchema,
        UsernameSchema,
        CodeKeySchema,
        AllowedActionsSchema,
      ]
      for (const schema of schemas) {
        const jsonSchema = z.toJSONSchema(schema)
        expect(jsonSchema).toBeTypeOf('object')
        expect(jsonSchema.type).toBeDefined()
      }
    })
  })
})
