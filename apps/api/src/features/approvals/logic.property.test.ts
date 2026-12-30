import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { ApprovalGraphSchema, ApprovalFieldsSchema, type ApprovalGraph } from '@verluma/contract'

import { graphIssue, tallyVotes, traverse } from './logic.ts'

describe('审批会签与条件图', () => {
  it('只有所有剩余票均投同意也无法达标才驳回', async () => {
    expect(tallyVotes(2, 0, 2)).toBe('active')
    expect(tallyVotes(2, 1, 1)).toBe('active')
    expect(tallyVotes(2, 2, 0)).toBe('approved')
    expect(tallyVotes(2, 0, 1)).toBe('rejected')
    expect(tallyVotes(3, 0, 2)).toBe('rejected')
    expect(tallyVotes(1, 1, 2)).toBe('approved')
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 250 }),
        fc.integer({ min: 0, max: 250 }),
        fc.integer({ min: 0, max: 250 }),
        (quorum, approved, remaining) => {
          const possible = Array.from(
            { length: remaining + 1 },
            (_, extra) => approved + extra >= quorum,
          )
          expect(tallyVotes(quorum, approved, remaining)).toBe(
            possible.every(Boolean) ? 'approved' : possible.some(Boolean) ? 'active' : 'rejected',
          )
        },
      ),
    )
  })
  it('驳回分支不可绕过人工同意，条件读取允许的 camelCase 业务字段', () => {
    const steps: ApprovalGraph['steps'] = [
      { id: 'start', config: { kind: 'start' }, title: '', position: { x: 0, y: 0 } },
      {
        id: 'review',
        config: {
          kind: 'approval',
          role: '',
          assignment: { kind: 'organizationLeader' },
          quorum: 1,
        },
        title: '',
        position: { x: 1, y: 0 },
      },
      {
        id: 'condition',
        config: { kind: 'condition', field: 'rowCount', threshold: 10 },
        title: '',
        position: { x: 2, y: 0 },
      },
      {
        id: 'ok',
        config: { kind: 'end', result: 'approved' },
        title: '',
        position: { x: 3, y: 0 },
      },
      {
        id: 'no',
        config: { kind: 'end', result: 'rejected' },
        title: '',
        position: { x: 3, y: 1 },
      },
    ]
    const graph: ApprovalGraph = {
      version: 3,
      steps,
      transitions: [
        { source: 'start', target: 'review', outcome: 'next' },
        { source: 'review', target: 'condition', outcome: 'approve' },
        { source: 'review', target: 'no', outcome: 'reject' },
        { source: 'condition', target: 'ok', outcome: 'atLeast' },
        { source: 'condition', target: 'no', outcome: 'below' },
      ],
    }
    expect(ApprovalGraphSchema.safeParse(graph).success).toBe(true)
    expect(ApprovalFieldsSchema.parse({ rowCount: 10 })).toEqual({ rowCount: 10 })
    expect(graphIssue(graph, ['rowCount'], true)).toBeUndefined()
    expect(graphIssue(graph, [], true)).toBeTruthy()
    expect(graphIssue(graph, ['rowCount'], false)).toBeTruthy()
    expect(traverse(graph, {}, { review: 'approve' }).kind).toBe('invalid')
    expect(traverse(graph, { rowCount: 10 }, { review: 'approve' })).toMatchObject({
      kind: 'end',
      result: 'approved',
    })
    const duplicate = { ...graph, transitions: [...graph.transitions, graph.transitions[1]!] }
    expect(graphIssue(duplicate, ['rowCount'], true)).toBe('流程连线无效或输出端口重复')
    graph.transitions[2]!.target = 'review'
    expect(graphIssue(graph, ['rowCount'], true)).toBe('审批流程不能成环')
    graph.transitions[2]!.target = 'ok'
    expect(graphIssue(graph, ['rowCount'], true)).toBeTruthy()
  })
})
