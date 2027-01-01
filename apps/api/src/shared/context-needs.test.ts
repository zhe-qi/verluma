import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { assessNeeds, type Evidence, type EvidenceFrame, type Need } from './context-needs.ts'

const frame: EvidenceFrame = {
  subject: 'employee',
  scope: 'north',
  goalVersion: 2,
  generation: 'published-2',
  ruleVersion: 'policy-3',
  at: '2026-01-01T10:00:00Z',
}
const need: Need = {
  id: 'eligible',
  accepts: ['observation'],
  onGap: 'stop',
  proofs: [['assigned', 'withinLimit'], ['waiver']],
}
function fact(condition: string, extra: Partial<Evidence> = {}): Evidence {
  return {
    subject: frame.subject,
    scope: frame.scope,
    goalVersion: frame.goalVersion,
    ruleVersion: frame.ruleVersion,
    generation: frame.generation,
    needId: need.id,
    id: condition,
    condition,
    kind: 'observation',
    verdict: 'supports',
    precision: 'exact',
    observedAt: frame.at,
    ...extra,
  }
}
const decision = (facts: Evidence[], changes?: Partial<Need>, now = frame) =>
  assessNeeds([{ ...need, ...changes }], facts, now).decisions[0]!

describe('按陈述判定需求', () => {
  it('空结果、无权威观察、仅相关的命中均不判定正反事实', () => {
    expect(decision([]).state).toBe('unchecked')
    expect(decision([], {}, { ...frame, checked: [need.id] }).state).toBe('unknown')
    expect(decision([fact('waiver', { kind: 'document' })]).state).toBe('unknown')
    expect(decision([fact('waiver', { verdict: 'relevant' })]).state).toBe('partial')
    expect(decision([fact('waiver', { precision: 'approximate' })]).blocked).toBe(true)
  })

  it('替代证明不能拼接，未排除全部备选时保留缺口', () => {
    expect(decision([fact('assigned')])).toMatchObject({ blocked: true, missing: ['withinLimit'] })
    expect(decision([fact('assigned'), fact('withinLimit')]).state).toBe('supported')
    const denied = fact('assigned', { verdict: 'refutes' })
    expect(decision([denied]).state).toBe('partial')
    expect(decision([denied, fact('waiver')]).state).toBe('supported')
    expect(decision([denied, fact('waiver', { verdict: 'refutes' })]).state).toBe('refuted')
    expect(decision([denied, fact('assigned'), fact('withinLimit')]).state).toBe('conflict')
    expect(decision([], { proofs: [[]] }).blocked).toBe(true)
  })

  it('复核主管范围、目标、规则、时间半开边界、集合代次与完整性', () => {
    for (const change of [
      { subject: 'other' },
      { scope: 'south' },
      { goalVersion: 1 },
      { invalidated: true },
      { generation: 'old' },
      { ruleVersion: 'old' },
      { validTo: frame.at },
      { validFrom: '2026-01-01T10:01:00Z' },
      { observedAt: '2026-01-01T10:00:00.000001Z' },
    ]) {
      expect(decision([fact('waiver', change)])).toMatchObject({
        state: 'stale',
        blocked: true,
        evidenceIds: [],
      })
    }
    expect(decision([fact('waiver', { validFrom: '2026-01-01T18:00:00+08:00' })]).state).toBe(
      'supported',
    )
    expect(decision([fact('waiver')], { exhaustive: true }).state).toBe('partial')
    expect(decision([fact('waiver', { complete: true })], { exhaustive: true }).state).toBe(
      'supported',
    )
    expect(
      decision(
        [fact('waiver', { complete: true, generation: undefined })],
        { exhaustive: true },
        { ...frame, generation: undefined },
      ).blocked,
    ).toBe(true)
  })

  it('可省略的结论保留冲突，必要依赖失效、缺失或成环时阻断依赖动作', () => {
    const deadline: Need = { id: 'deadline', accepts: ['document'], onGap: 'omitConclusion' }
    const evidence = [
      fact('waiver'),
      fact('deadline', {
        needId: 'deadline',
        kind: 'document',
        verdict: 'conflict',
      }),
    ]
    const partial = assessNeeds([need, deadline], evidence, frame)
    expect(partial.blocked).toBe(false)
    expect(partial.decisions.map((d) => d.state)).toEqual(['supported', 'conflict'])
    for (const dep of ['deadline', need.id, 'missing']) {
      expect(assessNeeds([{ ...need, dependsOn: [dep] }, deadline], evidence, frame).blocked).toBe(
        true,
      )
    }
    expect(
      assessNeeds(
        [
          { ...need, dependsOn: ['other'] },
          {
            ...need,
            id: 'other',
            dependsOn: [need.id],
          },
        ],
        [fact('waiver'), fact('waiver', { needId: 'other' })],
        frame,
      ).blocked,
    ).toBe(true)
    expect(() => assessNeeds([need, need], [], frame)).toThrow('需求标识重复')
  })

  it('任意多数量的过期、错误来源与相关命中均不能让必要步骤通过', () => {
    return fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            fact('waiver', { invalidated: true }),
            fact('withinLimit', { scope: 'south' }),
            fact('waiver', { kind: 'memory' }),
            fact('assigned'),
            fact('withinLimit', { verdict: 'relevant' }),
            fact('waiver', { kind: 'document' }),
          ),
        ),
        (items) => {
          expect(decision(items).blocked).toBe(true)
        },
      ),
    )
  })
})
