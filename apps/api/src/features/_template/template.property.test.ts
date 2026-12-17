import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  TEMPLATE_TRANSITIONS,
  evaluateTemplateTransition,
  normalizeTemplateCode,
  type TemplateStatus,
} from './logic.ts'

const TEMPLATE_STATUSES = Object.keys(TEMPLATE_TRANSITIONS) as TemplateStatus[]

const ALLOWED_TRANSITIONS = new Set<string>(['draft>published', 'published>archived'])

const templateStatusArbitrary = fc.constantFrom<TemplateStatus>(...TEMPLATE_STATUSES)

describe('_template logic（property-based）', () => {
  it('normalizeTemplateCode 幂等且只产出安全字符集，不吃掉首尾连字符', async () => {
    await fc.assert(
      fc.property(fc.string(), (raw) => {
        const normalized = normalizeTemplateCode(raw)
        expect(normalized).toMatch(/^[a-z0-9._-]*$/)
        expect(normalized).not.toMatch(/^-|-$/)
        expect(normalizeTemplateCode(normalized)).toBe(normalized)
      }),
    )
  })

  it('规范化折叠连续非法字符，并剥离任意长度的首尾连字符', async () => {
    await fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z ]{1,12}$/),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        (core, leadingHyphens, trailingHyphens) => {
          const raw = `${'-'.repeat(leadingHyphens)} ${core} ${'-'.repeat(trailingHyphens)}`
          const normalized = normalizeTemplateCode(raw)

          expect(normalized).not.toMatch(/^-|-$/)
          expect(normalized).not.toContain('--')
        },
      ),
    )
  })

  it('evaluateTemplateTransition 与状态跃迁真理表逐对一致', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        templateStatusArbitrary,
        templateStatusArbitrary,
        (rawCode, from, to) => {
          const normalizedCode = normalizeTemplateCode(rawCode)
          const expected =
            normalizedCode.length === 0
              ? ({ kind: 'empty_code' } as const)
              : ALLOWED_TRANSITIONS.has(`${from}>${to}`)
                ? ({
                    kind: 'allowed',
                    next: { code: normalizedCode, status: to },
                  } as const)
                : ({ kind: 'invalid_transition', from, to } as const)

          expect(evaluateTemplateTransition({ code: rawCode, status: from }, to)).toEqual(expected)
        },
      ),
    )
  })
})
