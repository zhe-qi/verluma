import * as z from 'zod'

import {
  amountOutcome,
  approvalReviewers,
  directoryIdSchema,
  HIGH_VALUE_AMOUNT,
  MAX_AMOUNT,
  MAX_STEPS,
  results,
  transitionId,
  type Outcome,
  type Workflow,
} from './workflow'
import type { ReviewerId } from './workflow-directory'

const voteSchema = z.object({
  stepId: z.string().min(1).max(100),
  reviewer: directoryIdSchema,
  decision: z.enum(['approve', 'reject']),
})

export type ApprovalVote = z.infer<typeof voteSchema>

export interface Simulation {
  amount: number
  path: string[]
  edges: string[]
  votes: ApprovalVote[]
}

export function startSimulation(workflow: Workflow, amount: number): Simulation | undefined {
  const start = workflow.steps.find((step) => step.config.kind === 'start')
  if (start && Number.isInteger(amount) && amount >= 1 && amount <= MAX_AMOUNT) {
    return { amount, path: [start.id], edges: [], votes: [] }
  }
}

export function currentStep(workflow: Workflow, run: Simulation) {
  return workflow.steps.find(({ id }) => id === run.path.at(-1))
}

function follow(workflow: Workflow, run: Simulation, outcome: Outcome) {
  const edge = workflow.transitions.find(
    ({ source, outcome: port }) => source === run.path.at(-1) && port === outcome,
  )
  return edge
    ? { ...run, path: [...run.path, edge.target], edges: [...run.edges, transitionId(edge)] }
    : run
}

export function advanceSimulation(workflow: Workflow, run: Simulation) {
  const config = currentStep(workflow, run)?.config
  if (config?.kind === 'start') {
    return follow(workflow, run, 'next')
  }
  if (config?.kind === 'condition') {
    return follow(workflow, run, amountOutcome(run.amount, config.threshold))
  }
  return run
}

export function voteInSimulation(workflow: Workflow, run: Simulation, vote: ApprovalVote) {
  const step = currentStep(workflow, run)
  if (step?.config.kind !== 'approval' || step.id !== vote.stepId) {
    return run
  }
  const reviewers = approvalReviewers(step.config)
  if (!reviewers.includes(vote.reviewer)) {
    return run
  }
  const votes = run.votes.filter(({ stepId }) => stepId === step.id)
  if (votes.some(({ reviewer }) => reviewer === vote.reviewer)) {
    return run
  }

  const next = { ...run, votes: [...run.votes, vote] }
  const approved =
    votes.filter(({ decision }) => decision === 'approve').length +
    Number(vote.decision === 'approve')
  if (approved >= step.config.quorum) {
    return follow(workflow, next, 'approve')
  }
  const remaining = reviewers.length - votes.length - 1
  return approved + remaining < step.config.quorum ? follow(workflow, next, 'reject') : next
}

export function repeatedApprovals(run: Simulation) {
  const approvedBy = new Map<ReviewerId, string>()
  return run.votes.filter(({ stepId, reviewer, decision }) => {
    if (decision === 'reject') {
      return false
    }
    const firstStep = approvedBy.get(reviewer)
    if (firstStep === undefined) {
      approvedBy.set(reviewer, stepId)
    }
    return firstStep !== undefined && firstStep !== stepId
  })
}

const scenarioSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(60),
  amount: z.number().int().min(1).max(MAX_AMOUNT),
  votes: z.array(voteSchema),
  path: z.array(z.string().min(1).max(100)).min(1).max(MAX_STEPS),
  result: z.enum(results),
})
export type SavedScenario = z.infer<typeof scenarioSchema>
export type Scenario = Omit<SavedScenario, 'title'>
export const MAX_SCENARIOS = 20

export function readSavedScenarios(value: unknown) {
  const parsed = z.array(scenarioSchema).max(MAX_SCENARIOS).safeParse(value)
  return parsed.success && new Set(parsed.data.map(({ id }) => id)).size === parsed.data.length
    ? parsed.data
    : undefined
}

type ReplayResult =
  | { status: 'passed' | 'changed'; run: Simulation; result: Scenario['result'] }
  | { status: 'incomplete'; run: Simulation | undefined }

export function replayScenario(workflow: Workflow, scenario: Scenario): ReplayResult {
  let run = startSimulation(workflow, scenario.amount)
  let index = 0
  while (run && run.path.length <= MAX_STEPS) {
    const step = currentStep(workflow, run)
    if (step?.config.kind === 'end') {
      const result = step.config.result
      const matches =
        result === scenario.result &&
        index === scenario.votes.length &&
        run.path.length === scenario.path.length &&
        run.path.every((id, stepIndex) => id === scenario.path[stepIndex])
      return { status: matches ? 'passed' : 'changed', result, run }
    }
    const vote = scenario.votes.at(index)
    const next: Simulation =
      step?.config.kind === 'approval'
        ? vote
          ? voteInSimulation(workflow, run, vote)
          : run
        : advanceSimulation(workflow, run)
    if (next === run) {
      break
    }
    if (step?.config.kind === 'approval') {
      index += 1
    }
    run = next
  }
  return { status: 'incomplete', run }
}

const managerApproval: ApprovalVote = { stepId: 'manager', reviewer: 'a', decision: 'approve' }
const financeApproval: ApprovalVote = { stepId: 'finance', reviewer: 'b', decision: 'approve' }

const toAmount = ['start', 'manager', 'amount']
const toFinance = [...toAmount, 'finance']

export const exampleScenarios: readonly Scenario[] = [
  {
    id: 'below',
    amount: HIGH_VALUE_AMOUNT - 1,
    votes: [managerApproval],
    path: [...toAmount, 'approved'],
    result: 'approved',
  },
  {
    id: 'equal',
    amount: HIGH_VALUE_AMOUNT,
    votes: [managerApproval, financeApproval, { ...financeApproval, reviewer: 'c' }],
    path: [...toFinance, 'approved'],
    result: 'approved',
  },
  {
    id: 'above',
    amount: HIGH_VALUE_AMOUNT + 1,
    votes: [
      managerApproval,
      { ...financeApproval, decision: 'reject' },
      { ...financeApproval, reviewer: 'c' },
      { ...financeApproval, reviewer: 'd' },
    ],
    path: [...toFinance, 'approved'],
    result: 'approved',
  },
  {
    id: 'manager-rejected',
    amount: HIGH_VALUE_AMOUNT,
    votes: [{ ...managerApproval, decision: 'reject' }],
    path: ['start', 'manager', 'rejected'],
    result: 'rejected',
  },
  {
    id: 'finance-rejected',
    amount: HIGH_VALUE_AMOUNT,
    votes: [
      managerApproval,
      { ...financeApproval, decision: 'reject' },
      { ...financeApproval, reviewer: 'c', decision: 'reject' },
    ],
    path: [...toFinance, 'rejected'],
    result: 'rejected',
  },
]
