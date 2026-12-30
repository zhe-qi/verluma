import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  ApprovalGraphSchema,
  ApprovalFieldsSchema,
  type ApprovalConfig,
  type ApprovalGraph,
} from '@verluma/contract'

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

  function reviewGraph(
    review: ApprovalConfig = {
      kind: 'approval',
      role: '',
      assignment: { kind: 'organizationLeader' },
      quorum: 1,
    },
  ): ApprovalGraph {
    const steps: ApprovalGraph['steps'] = [
      { id: 'start', config: { kind: 'start' }, title: '', position: { x: 0, y: 0 } },
      {
        id: 'review',
        config: review,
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
    return {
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
  }

  it('驳回分支不可绕过人工同意，条件读取允许的 camelCase 业务字段', () => {
    const graph = reviewGraph()
    expect(ApprovalGraphSchema.safeParse(graph).success).toBe(true)
    expect(ApprovalFieldsSchema.parse({ rowCount: 10 })).toEqual({ rowCount: 10 })
    expect(graphIssue(graph, ['rowCount'], true)).toBeUndefined()
    expect(graphIssue(graph, [], true)).toBe('条件字段不在业务允许列表中')
    expect(graphIssue(graph, ['rowCount'], false)).toBe('组织负责人不可用或票数超过一票')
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
    expect(graphIssue(graph, ['rowCount'], true)).toBe('批准结果至少需要一个审批节点同意')
  })

  it('发布时校验角色编号、人员去重以及各指派方式的票数上限', () => {
    const first = '0195b4e2-0000-7000-8000-000000000001'
    const second = '0195b4e2-0000-7000-8000-000000000002'
    const check = (assignment: ApprovalConfig['assignment'], quorum: number, role = '') =>
      graphIssue(reviewGraph({ kind: 'approval', assignment, quorum, role }), ['rowCount'], true)
    expect(check({ kind: 'role' }, 1, first)).toBeUndefined()
    expect(check({ kind: 'role' }, 1, 'member')).toBe('角色指派需要有效的角色 ID')
    expect(check({ kind: 'organizationLeader' }, 2)).toBe('组织负责人不可用或票数超过一票')
    expect(check({ kind: 'people', ids: [first, second] }, 2)).toBeUndefined()
    expect(check({ kind: 'people', ids: [first, second] }, 3)).toBe(
      '指派人员重复或同意票数超过人数',
    )
    expect(check({ kind: 'people', ids: [first, first] }, 1)).toBe('指派人员重复或同意票数超过人数')
  })

  it('重复编号和多个入口分别阻止发布', () => {
    const graph = reviewGraph()
    graph.steps.push({ ...graph.steps[1]! })
    expect(graphIssue(graph, ['rowCount'], true)).toBe('流程节点编号必须唯一，且只能有一个开始节点')
    graph.steps.pop()
    graph.steps.push({ ...graph.steps[0]!, id: 'another' })
    expect(graphIssue(graph, ['rowCount'], true)).toBe('流程节点编号必须唯一，且只能有一个开始节点')
  })

  it.each([
    { source: 'missing', target: 'no', outcome: 'reject' },
    { source: 'review', target: 'missing', outcome: 'reject' },
    { source: 'review', target: 'start', outcome: 'reject' },
    { source: 'review', target: 'no', outcome: 'below' },
  ] as const)('拒绝无效连线 $source → $target ($outcome)', (edge) => {
    const graph = reviewGraph()
    graph.transitions[2] = edge
    expect(graphIssue(graph, ['rowCount'], true)).toBe('流程连线无效或输出端口重复')
  })

  it('区分未连线端口、不可达节点和缺少批准终点', () => {
    const graph = reviewGraph()
    const below = graph.transitions.pop()!
    expect(graphIssue(graph, ['rowCount'], true)).toBe('节点存在未连线的输出端口')
    graph.transitions.push(below)
    graph.transitions[3]!.target = 'no'
    expect(graphIssue(graph, ['rowCount'], true)).toBe('存在从起点不可达的节点')
    graph.transitions[3]!.target = 'ok'
    graph.steps[3]!.config = { kind: 'end', result: 'rejected' }
    expect(graphIssue(graph, ['rowCount'], true)).toBe('流程需要审批通过终点')
  })

  it('从开始节点寻找待审人，驳回直接结束，同意后按阈值分流', () => {
    const graph = reviewGraph()
    const review = graph.steps[1]!
    graph.steps.reverse()
    expect(traverse(graph, {}, {})).toEqual({
      kind: 'wait',
      step: review,
      path: ['start', 'review'],
    })
    expect(traverse(graph, { rowCount: 10 }, { review: 'reject' })).toEqual({
      kind: 'end',
      result: 'rejected',
      path: ['start', 'review', 'no'],
    })
    expect(traverse(graph, { rowCount: 9 }, { review: 'approve' })).toEqual({
      kind: 'end',
      result: 'rejected',
      path: ['start', 'review', 'condition', 'no'],
    })
    expect(traverse(graph, { rowCount: 10 }, { review: 'approve' })).toEqual({
      kind: 'end',
      result: 'approved',
      path: ['start', 'review', 'condition', 'ok'],
    })
  })

  it('条件未达标和人工驳回可以汇入同一个拒绝终点', () => {
    const graph = reviewGraph()
    graph.transitions = [
      { source: 'start', outcome: 'next', target: 'condition' },
      { source: 'condition', outcome: 'atLeast', target: 'review' },
      { source: 'condition', outcome: 'below', target: 'no' },
      { source: 'review', outcome: 'approve', target: 'ok' },
      { source: 'review', outcome: 'reject', target: 'no' },
    ]
    expect(graphIssue(graph, ['rowCount'], true)).toBeUndefined()
    expect(traverse(graph, { rowCount: 9 }, {})).toEqual({
      kind: 'end',
      result: 'rejected',
      path: ['start', 'condition', 'no'],
    })
    expect(traverse(graph, { rowCount: 10 }, {})).toMatchObject({
      kind: 'wait',
      step: { id: 'review' },
    })
  })

  it('多级审批按节点查找同名出口，复核通过后不能再次回到复核节点', () => {
    const graph = reviewGraph()
    graph.steps.push({ ...graph.steps[1]!, id: 'second' })
    graph.transitions[1]!.target = 'second'
    graph.transitions.push(
      { source: 'second', outcome: 'approve', target: 'condition' },
      { source: 'second', outcome: 'reject', target: 'no' },
    )
    expect(graphIssue(graph, ['rowCount'], true)).toBeUndefined()
    expect(traverse(graph, {}, { review: 'approve' })).toMatchObject({
      kind: 'wait',
      step: { id: 'second' },
    })
    expect(traverse(graph, { rowCount: 10 }, { review: 'approve', second: 'approve' })).toEqual({
      kind: 'end',
      result: 'approved',
      path: ['start', 'review', 'second', 'condition', 'ok'],
    })
  })

  it('续跑从本次表决的后继开始，不重新读取历史决定', () => {
    const graph = reviewGraph()
    graph.steps[2]!.config = { kind: 'condition', threshold: 10 }
    expect(graphIssue(graph, ['amount'], true)).toBeUndefined()
    expect(
      traverse(
        graph,
        { amount: 10 },
        { review: 'reject' },
        { stepId: 'review', outcome: 'approve' },
      ),
    ).toEqual({ kind: 'end', result: 'approved', path: ['condition', 'ok'] })
    expect(traverse(graph, {}, {}, { stepId: 'review', outcome: 'reject' })).toEqual({
      kind: 'end',
      result: 'rejected',
      path: ['no'],
    })
  })

  it('快照只使用自有字段，不采纳继承的决定、继承的分支值或非有限数', () => {
    const graph = reviewGraph()
    const inherited = {}
    Object.setPrototypeOf(inherited, { review: 'approve', rowCount: 10 })
    expect(traverse(graph, { rowCount: 10 }, inherited).kind).toBe('wait')
    for (const fields of [inherited, { rowCount: Infinity }, { rowCount: Number.NaN }]) {
      expect(traverse(graph, fields, { review: 'approve' })).toEqual({
        kind: 'invalid',
        message: '业务快照缺少分支判断所需的数字字段',
      })
    }
  })

  it('缺失后继或目标节点时返回无效快照，不能自动批准', () => {
    const graph = reviewGraph()
    const invalid = { kind: 'invalid', message: '流程快照缺少有效的后续节点' }
    expect(traverse({ ...graph, steps: graph.steps.slice(1) }, {}, {})).toEqual(invalid)
    graph.transitions[1]!.target = 'missing'
    expect(traverse(graph, {}, { review: 'approve' })).toEqual(invalid)
    graph.transitions = []
    expect(traverse(graph, {}, {})).toEqual(invalid)
    expect(graphIssue(graph, ['rowCount'], true)).toBe('节点存在未连线的输出端口')
  })
})
