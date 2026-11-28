import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  ERROR_CATALOG,
  extractPlaceholders,
  formatErrorMessage,
  type ErrorParamValue,
} from './errors.ts'

const TEMPLATE_SAFE_VALUE_PATTERN = /^[^{}]*$/

const errorParamValueArbitrary = fc.oneof(
  fc.stringMatching(TEMPLATE_SAFE_VALUE_PATTERN),
  fc.integer(),
  fc.boolean(),
)

const placeholderNameArbitrary = fc.stringMatching(/^[a-zA-Z0-9_]+$/)

const templatePartsArbitrary = fc.array(
  fc.record({
    prefix: fc.stringMatching(TEMPLATE_SAFE_VALUE_PATTERN),
    name: placeholderNameArbitrary,
  }),
  { maxLength: 8 },
)

describe('ERROR_CATALOG（property-based）', () => {
  it('formatErrorMessage 对任意参数值都完整替换占位符且保留值本身', () => {
    fc.assert(
      fc.property(errorParamValueArbitrary, (resource) => {
        const message = formatErrorMessage('NOT_FOUND', { resource })
        expect(message).not.toContain('{{')
        expect(message).toContain(String(resource))
      }),
    )

    fc.assert(
      fc.property(
        errorParamValueArbitrary,
        errorParamValueArbitrary,
        errorParamValueArbitrary,
        (resource, field, value) => {
          const message = formatErrorMessage('UNIQUE_VIOLATION', { resource, field, value })
          expect(message).not.toContain('{{')
          expect(message).toContain(String(resource))
          expect(message).toContain(String(field))
          expect(message).toContain(String(value))
        },
      ),
    )
  })

  it('extractPlaceholders 去重并按首次出现顺序返回模板变量', () => {
    fc.assert(
      fc.property(templatePartsArbitrary, (parts) => {
        const template = parts.map(({ prefix, name }) => `${prefix}{{${name}}}`).join('')
        const expected = [...new Set(parts.map(({ name }) => name))]
        const placeholders = extractPlaceholders(template)

        expect(placeholders).toEqual(expected)
        expect(new Set(placeholders).size).toBe(placeholders.length)
      }),
    )
  })

  it('类型系统之外的缺参调用保留原始占位符而不是抛错', () => {
    expect(formatErrorMessage('NOT_FOUND', {} as never)).toBe(ERROR_CATALOG.NOT_FOUND.message)
  })

  it('数值与布尔参数按 String(value) 语义渲染', () => {
    const retryAfterSeconds: ErrorParamValue = 30
    const value: ErrorParamValue = false

    expect(formatErrorMessage('RATE_LIMITED', { retryAfterSeconds })).toContain('30')
    expect(
      formatErrorMessage('UNIQUE_VIOLATION', { resource: '账号', field: '启用', value }),
    ).toContain('false')
  })
})
