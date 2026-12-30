import { describe, expect, it } from 'vitest'

import {
  HIGH_VALUE_AMOUNT,
  approvalReviewers,
  connectionIssue,
  connectionTargets,
  exampleWorkflow,
  outputsFor,
  readWorkflow,
  setTransition,
  validateWorkflow,
  type StepConfig,
  type Transition,
  type Workflow,
} from './workflow'
import { compareWorkflows } from './workflow-diff'
import { arrangeWorkflow, NODE_WIDTH } from './workflow-layout'
import {
  advanceSimulation,
  exampleScenarios,
  repeatedApprovals,
  replayScenario,
  startSimulation,
  voteInSimulation,
  type Simulation,
} from './workflow-run'

function changeStep(workflow: Workflow, id: string, config: StepConfig) {
  return {
    ...workflow,
    steps: workflow.steps.map((step) => (step.id === id ? { ...step, config } : step)),
  }
}

const approveAsManager = { stepId: 'manager', reviewer: 'a', decision: 'approve' } as const
const voteInFinance = { stepId: 'finance', reviewer: 'b', decision: 'approve' } as const

function reachFinance(workflow = exampleWorkflow): Simulation {
  const run = startSimulation(workflow, HIGH_VALUE_AMOUNT)
  if (!run) {
    throw new Error('采购示例应能开始模拟')
  }
  return advanceSimulation(
    workflow,
    voteInSimulation(workflow, advanceSimulation(workflow, run), approveAsManager),
  )
}

describe('采购审批流', () => {
  it('真实流程导入遵循服务端人员标识，示例人员只在本地可用', () => {
    expect(readWorkflow(exampleWorkflow)).toEqual(exampleWorkflow)
    expect(readWorkflow(exampleWorkflow, true)).toBeUndefined()
    const live = {
      ...exampleWorkflow,
      steps: exampleWorkflow.steps.map((step) => {
        const { config } = step
        if (config.kind !== 'approval' || config.assignment.kind !== 'people') {
          return step
        }
        const ids = config.assignment.ids.map(() => crypto.randomUUID())
        return { ...step, config: { ...config, assignment: { kind: 'people', ids } } }
      }),
    }
    expect(readWorkflow(live, true)).toEqual(live)
  })

  it('分支可选目标与逐个试连一致，保留当前目标并排除所有上游节点', () => {
    const { steps, transitions } = exampleWorkflow
    for (const step of steps) {
      const source = step.id
      for (const outcome of outputsFor(step)) {
        const draft = {
          ...exampleWorkflow,
          transitions: transitions.filter(
            (edge) => edge.source !== source || edge.outcome !== outcome,
          ),
        }
        const expected = steps.filter(
          ({ id }) => !connectionIssue(draft, { source, outcome, target: id }),
        )
        expect(connectionTargets(exampleWorkflow, source)).toEqual(expected)
      }
    }
  })

  it('导入允许未连接的草稿，拒绝孤立环、自环、重复端口和无效端点', () => {
    const draft = (transitions: Transition[]) => ({ ...exampleWorkflow, transitions })
    const edge = { source: 'manager', outcome: 'approve', target: 'finance' } as const
    expect(readWorkflow(draft([edge]))).toEqual(draft([edge]))
    for (const invalid of [
      { source: 'finance', outcome: 'reject', target: 'manager' },
      { source: 'finance', outcome: 'approve', target: 'finance' },
      { ...edge, target: 'approved' },
      { ...edge, source: 'missing' },
      { ...edge, source: 'approved' },
      { ...edge, outcome: 'next' },
    ] satisfies Transition[]) {
      expect(readWorkflow(draft([edge, invalid]))).toBeUndefined()
    }
    expect(readWorkflow(draft([{ ...edge, target: 'missing' }]))).toBeUndefined()
    expect(readWorkflow(draft([{ ...edge, target: 'start' }]))).toBeUndefined()
  })

  it('拒绝重复审批人或超过人数的门槛', () => {
    expect(
      readWorkflow(
        changeStep(exampleWorkflow, 'finance', {
          kind: 'approval',
          role: 'finance',
          assignment: { kind: 'people', ids: ['b', 'b'] },
          quorum: 2,
        }),
      ),
    ).toBeUndefined()
    expect(
      readWorkflow(
        changeStep(exampleWorkflow, 'finance', {
          kind: 'approval',
          role: 'finance',
          assignment: { kind: 'people', ids: ['b'] },
          quorum: 2,
        }),
      ),
    ).toBeUndefined()
  })

  it('按目录解析角色与指定人员，检查会签人数', () => {
    const byRole = {
      kind: 'approval',
      role: 'security',
      assignment: { kind: 'role' },
      quorum: 6,
    } as const
    const reviewers = approvalReviewers(byRole)
    expect(reviewers).toHaveLength(8)
    expect(reviewers).toContain('demo-081')
    const workflow = changeStep(exampleWorkflow, 'finance', byRole)
    expect(readWorkflow(workflow)).toEqual(workflow)
    expect(validateWorkflow(workflow).valid).toBe(true)

    let run = reachFinance(workflow)
    const initial = run
    expect(voteInSimulation(workflow, run, { ...voteInFinance, reviewer: 'b' })).toBe(initial)
    for (const reviewer of reviewers.slice(0, 6)) {
      run = voteInSimulation(workflow, run, { ...voteInFinance, reviewer })
    }
    expect(run.path.at(-1)).toBe('approved')

    const byPeople = changeStep(exampleWorkflow, 'finance', {
      ...byRole,
      assignment: { kind: 'people', ids: [...reviewers] },
    })
    expect(readWorkflow(byPeople)).toEqual(byPeople)
    expect(validateWorkflow(byPeople).valid).toBe(true)
    const missingPerson = changeStep(exampleWorkflow, 'finance', {
      ...byRole,
      quorum: 1,
      assignment: { kind: 'people', ids: ['retired-directory-member'] },
    })
    expect(validateWorkflow(missingPerson)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'invalidAssignment', reason: 'unknownReviewer' })],
    })
    const impossible = changeStep(exampleWorkflow, 'finance', { ...byRole, quorum: 9 })
    expect(validateWorkflow(impossible)).toMatchObject({
      valid: false,
      issues: [
        expect.objectContaining({ code: 'invalidAssignment', reason: 'notEnoughReviewers' }),
      ],
    })
  })

  it('识别互相矛盾的条件与流程无法通过的情形', () => {
    const extra = {
      ...exampleWorkflow,
      steps: [
        ...exampleWorkflow.steps,
        {
          id: 'second',
          title: '',
          position: { x: 0, y: 0 },
          config: { kind: 'condition', threshold: 20_000 },
        } satisfies Workflow['steps'][number],
      ],
    }
    const connections: Transition[] = [
      { source: 'amount', outcome: 'below', target: 'second' },
      { source: 'second', outcome: 'atLeast', target: 'rejected' },
      { source: 'second', outcome: 'below', target: 'approved' },
    ]
    const draft = connections.reduce(setTransition, extra)
    expect(validateWorkflow(draft)).toMatchObject({
      valid: true,
      warnings: [
        expect.objectContaining({
          code: 'unreachableBranch',
          outcome: 'atLeast',
          step: expect.objectContaining({ id: 'second' }),
        }),
      ],
    })

    const unapprovable = setTransition(
      setTransition(draft, {
        source: 'second',
        outcome: 'atLeast',
        target: 'approved',
      }),
      { source: 'second', outcome: 'below', target: 'rejected' },
    )
    const finishFinance = setTransition(unapprovable, {
      source: 'finance',
      outcome: 'approve',
      target: 'rejected',
    })
    expect(validateWorkflow(finishFinance)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'noApprovedPath' })],
    })
  })

  it('会签拒绝重复投票、达到门槛即通过、无法达标即驳回', () => {
    const initial = reachFinance()
    const first = voteInSimulation(exampleWorkflow, initial, voteInFinance)
    expect(first.path.at(-1)).toBe('finance')
    expect(voteInSimulation(exampleWorkflow, first, { ...voteInFinance, decision: 'reject' })).toBe(
      first,
    )
    expect(voteInSimulation(exampleWorkflow, first, { ...voteInFinance, reviewer: 'e' })).toBe(
      first,
    )
    const passed = voteInSimulation(exampleWorkflow, first, { ...voteInFinance, reviewer: 'c' })
    expect(passed.path.at(-1)).toBe('approved')
    expect(voteInSimulation(exampleWorkflow, passed, { ...voteInFinance, reviewer: 'd' })).toBe(
      passed,
    )

    const rejected = voteInSimulation(exampleWorkflow, initial, {
      ...voteInFinance,
      decision: 'reject',
    })
    expect(rejected.path.at(-1)).toBe('finance')
    expect(
      voteInSimulation(exampleWorkflow, rejected, {
        ...voteInFinance,
        reviewer: 'c',
        decision: 'reject',
      }).path.at(-1),
    ).toBe('rejected')
  })

  it('跨角色识别同一人重复通过，并记录模拟中的实际重复投票', () => {
    const workflow = changeStep(exampleWorkflow, 'finance', {
      kind: 'approval',
      role: 'finance',
      assignment: { kind: 'people', ids: ['a', 'b', 'c'] },
      quorum: 2,
    })
    expect(validateWorkflow(workflow).warnings).toEqual([
      expect.objectContaining({ code: 'repeatReviewer', reviewer: 'a' }),
    ])
    const initial = reachFinance(workflow)
    const run = voteInSimulation(workflow, initial, { ...voteInFinance, reviewer: 'a' })
    expect(repeatedApprovals(run)).toEqual([{ ...voteInFinance, reviewer: 'a' }])
  })

  it('回放同一套金额边界与审批结果，并检测修改规则后的路径变化', () => {
    expect(
      exampleScenarios.map((scenario) => replayScenario(exampleWorkflow, scenario).status),
    ).toEqual(['passed', 'passed', 'passed', 'passed', 'passed'])
    const edited = changeStep(exampleWorkflow, 'amount', {
      kind: 'condition',
      threshold: HIGH_VALUE_AMOUNT + 2,
    })
    expect(exampleScenarios.map((scenario) => replayScenario(edited, scenario).status)).toEqual([
      'passed',
      'changed',
      'changed',
      'passed',
      'changed',
    ])
    const removedReviewer = changeStep(exampleWorkflow, 'finance', {
      kind: 'approval',
      role: 'finance',
      assignment: { kind: 'people', ids: ['c', 'd'] },
      quorum: 2,
    })
    expect(
      exampleScenarios.map((scenario) => replayScenario(removedReviewer, scenario).status),
    ).toEqual(['passed', 'incomplete', 'incomplete', 'passed', 'incomplete'])
  })

  it('整理布局的确定性和导入差异基于同一组稳定的节点与分支 ID', () => {
    const positions = arrangeWorkflow(exampleWorkflow)
    expect(positions.size).toBe(exampleWorkflow.steps.length)
    expect(positions.get('finance')?.x).toBeGreaterThan(NODE_WIDTH)
    const arranged = {
      ...exampleWorkflow,
      steps: exampleWorkflow.steps.map((step) => ({
        ...step,
        position: positions.get(step.id) ?? step.position,
      })),
    }
    expect(arrangeWorkflow(arranged)).toEqual(positions)
    expect(compareWorkflows(exampleWorkflow, arranged)).toMatchObject({
      steps: expect.arrayContaining([expect.objectContaining({ key: 'approved' })]),
      transitions: [],
    })
    const rerouted = setTransition(exampleWorkflow, {
      source: 'amount',
      outcome: 'below',
      target: 'finance',
    })
    expect(compareWorkflows(exampleWorkflow, rerouted)).toMatchObject({
      steps: [],
      transitions: [{ before: { target: 'approved' }, after: { target: 'finance' } }],
    })
  })
})
