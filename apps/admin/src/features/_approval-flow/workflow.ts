import * as z from 'zod'

import { findReviewer, findRole, membersForRole, type ReviewerId } from './workflow-directory'

export const MAX_STEPS = 30
export const MAX_AMOUNT = 100_000_000
export const HIGH_VALUE_AMOUNT = 10_000

const oldRoles = ['manager', 'finance', 'procurement'] as const
const oldReviewerIds = ['a', 'b', 'c', 'd', 'e'] as const
const oldDefaultReviewers = { manager: 'a', finance: 'b', procurement: 'e' } as const

export const directoryIdSchema = z.string().min(1).max(100)
export const results = ['approved', 'rejected'] as const
export const outcomes = ['next', 'approve', 'reject', 'atLeast', 'below'] as const

const nonApprovalConfigs = [
  z.object({ kind: z.literal('start') }),
  z.object({
    kind: z.literal('condition'),
    field: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,99}$/)
      .optional(),
    threshold: z.number(),
  }),
  z.object({ kind: z.literal('end'), result: z.enum(results) }),
] as const

const oldApproval = z.object({ kind: z.literal('approval'), role: z.enum(oldRoles) })
const previousApproval = oldApproval
  .extend({
    reviewers: z.array(z.enum(oldReviewerIds)).min(1),
    quorum: z.number().int().min(1),
  })
  .refine(
    ({ reviewers, quorum }) =>
      new Set(reviewers).size === reviewers.length && quorum <= reviewers.length,
  )
const approvalConfig = z
  .object({
    kind: z.literal('approval'),
    role: z.string().max(100),
    assignment: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('role') }),
      z.object({ kind: z.literal('people'), ids: z.array(directoryIdSchema).min(1).max(250) }),
      z.object({ kind: z.literal('organizationLeader') }),
    ]),
    quorum: z.number().int().min(1).max(250),
    timeoutMinutes: z.number().int().min(1).max(43200).optional(),
  })
  .refine(
    ({ assignment, quorum }) =>
      assignment.kind !== 'people' ||
      (new Set(assignment.ids).size === assignment.ids.length && quorum <= assignment.ids.length),
  )
const stepConfig = z.discriminatedUnion('kind', [...nonApprovalConfigs, approvalConfig])

const stepSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().trim().max(60),
  config: stepConfig,
  position: z.object({ x: z.number(), y: z.number() }),
})

const transitionSchema = z.object({
  source: z.string(),
  target: z.string(),
  outcome: z.enum(outcomes),
})

const workflowSchema = z.object({
  version: z.literal(3),
  steps: z.array(stepSchema).max(MAX_STEPS),
  transitions: z.array(transitionSchema).max(MAX_STEPS * 2),
})

const legacyWorkflowSchema = workflowSchema.extend({
  version: z.literal(1),
  steps: z
    .array(
      stepSchema.extend({
        config: z.discriminatedUnion('kind', [...nonApprovalConfigs, oldApproval]),
      }),
    )
    .max(MAX_STEPS),
})

const previousWorkflowSchema = workflowSchema.extend({
  version: z.literal(2),
  steps: z
    .array(
      stepSchema.extend({
        config: z.discriminatedUnion('kind', [...nonApprovalConfigs, previousApproval]),
      }),
    )
    .max(MAX_STEPS),
})
const supportedWorkflowSchema = z.discriminatedUnion('version', [
  workflowSchema,
  previousWorkflowSchema,
  legacyWorkflowSchema,
])

export type Workflow = z.infer<typeof workflowSchema>
export type Step = z.infer<typeof stepSchema>
export type StepConfig = z.infer<typeof stepConfig>
type Role = string
export type ApprovalConfig = z.infer<typeof approvalConfig>
export type StepKind = StepConfig['kind']
export type Outcome = (typeof outcomes)[number]
export type Transition = z.infer<typeof transitionSchema>

export function createApproval(role: Role): ApprovalConfig {
  return { kind: 'approval', role, assignment: { kind: 'role' }, quorum: 1 }
}

export function approvalReviewers(config: ApprovalConfig): readonly ReviewerId[] {
  switch (config.assignment.kind) {
    case 'role':
      return membersForRole(config.role)
    case 'people':
      return config.assignment.ids.filter((id) => findReviewer(id) !== undefined)
    case 'organizationLeader':
      return []
  }
}

export interface WorkflowCapabilities {
  readonly fields: readonly string[]
  readonly organizationLeader: boolean
}

export function approvalAssignmentIssue(config: ApprovalConfig, live?: WorkflowCapabilities) {
  if (live) {
    const { assignment, quorum, role } = config
    if (assignment.kind === 'organizationLeader') {
      return live.organizationLeader && quorum === 1 ? undefined : 'invalidOrganizationLeader'
    }
    if (assignment.kind === 'role') {
      return z.uuid().safeParse(role).success ? undefined : 'unknownRole'
    }
    if (!assignment.ids.every((id) => z.uuid().safeParse(id).success)) {
      return 'unknownReviewer'
    }
    return new Set(assignment.ids).size < quorum ? 'notEnoughReviewers' : undefined
  }
  if (!findRole(config.role)) {
    return 'unknownRole'
  }
  const count = approvalReviewers(config).length
  if (config.assignment.kind === 'people' && count !== config.assignment.ids.length) {
    return 'unknownReviewer'
  }
  if (count < config.quorum) {
    return 'notEnoughReviewers'
  }
  return undefined
}

const stepOutputs: Record<StepKind, readonly Outcome[]> = {
  start: ['next'],
  approval: ['approve', 'reject'],
  condition: ['atLeast', 'below'],
  end: [],
}

export function outputsFor(step: Step) {
  return stepOutputs[step.config.kind]
}

export function transitionId({ source, outcome }: Pick<Transition, 'source' | 'outcome'>) {
  return JSON.stringify([source, outcome])
}

function reachableFrom(start: string, transitions: readonly Transition[]) {
  const outgoing = new Map<string, string[]>()
  for (const { source, target } of transitions) {
    const targets = outgoing.get(source) ?? []
    targets.push(target)
    outgoing.set(source, targets)
  }

  const visited = new Set<string>()
  const pending = [start]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (!visited.has(id)) {
      visited.add(id)
      pending.push(...(outgoing.get(id) ?? []))
    }
  }
  return visited
}

export function connectionIssue(workflow: Workflow, connection: Transition) {
  const { source, target, outcome } = connection
  const from = workflow.steps.find((step) => step.id === source)
  const to = workflow.steps.find((step) => step.id === target)
  if (!from || !to || to.config.kind === 'start' || !outputsFor(from).includes(outcome)) {
    return 'invalidPort'
  }
  if (workflow.transitions.some((edge) => edge.source === source && edge.outcome === outcome)) {
    return 'occupied'
  }
  if (reachableFrom(target, workflow.transitions).has(source)) {
    return 'cycle'
  }
  return undefined
}

export function setTransition(workflow: Workflow, connection: Transition) {
  const id = transitionId(connection)
  const existing = workflow.transitions.find((edge) => transitionId(edge) === id)
  if (existing?.target === connection.target) {
    return workflow
  }
  const next = {
    ...workflow,
    transitions: workflow.transitions.filter((edge) => transitionId(edge) !== id),
  }
  if (!connection.target) {
    return existing ? next : workflow
  }
  return connectionIssue(next, connection)
    ? workflow
    : { ...next, transitions: [...next.transitions, connection] }
}

export function removeStep(workflow: Workflow, id: string): Workflow {
  const step = workflow.steps.find((item) => item.id === id)
  if (!step || step.config.kind === 'start') {
    return workflow
  }
  return {
    ...workflow,
    steps: workflow.steps.filter((item) => item.id !== id),
    transitions: workflow.transitions.filter((edge) => edge.source !== id && edge.target !== id),
  }
}

function parseWorkflow(value: unknown): Workflow | undefined {
  const parsed = supportedWorkflowSchema.safeParse(value)
  if (!parsed.success) {
    return undefined
  }
  const workflow = parsed.data
  if (workflow.version === 3) {
    return workflow
  }

  return {
    version: 3,
    steps: workflow.steps.map((step): Step => {
      const config = step.config
      if (config.kind !== 'approval') {
        return { ...step, config }
      }
      // 旧草稿明确选定的人继续按人员指派，保留原有审批范围与票数。
      const previous = 'reviewers' in config
      return {
        ...step,
        config: {
          kind: 'approval',
          role: config.role,
          assignment: {
            kind: 'people',
            ids: previous ? config.reviewers : [oldDefaultReviewers[config.role]],
          },
          quorum: previous ? config.quorum : 1,
        },
      }
    }),
    transitions: workflow.transitions,
  }
}

export function readWorkflow(value: unknown, live = false) {
  const workflow = parseWorkflow(value)
  if (!workflow) {
    return undefined
  }
  const { steps, transitions } = workflow
  if (
    new Set(steps.map((step) => step.id)).size !== steps.length ||
    steps.filter(({ config }) => config.kind === 'start').length !== 1
  ) {
    return undefined
  }
  if (
    !live &&
    steps.some(
      ({ config }) =>
        (config.kind === 'condition' &&
          (!Number.isInteger(config.threshold) ||
            config.threshold < 1 ||
            config.threshold > MAX_AMOUNT)) ||
        (config.kind === 'approval' &&
          (!config.role || config.assignment.kind === 'organizationLeader')),
    )
  ) {
    return undefined
  }
  const accepted: Transition[] = []
  for (const edge of transitions) {
    if (connectionIssue({ ...workflow, transitions: accepted }, edge)) {
      return undefined
    }
    accepted.push(edge)
  }
  return workflow
}

export function orderSteps(workflow: Workflow) {
  const outgoing = Map.groupBy(workflow.transitions, (edge) => edge.source)
  const incoming = Map.groupBy(workflow.transitions, (edge) => edge.target)
  const remainingInputs = new Map(
    workflow.steps.map((step) => [step.id, incoming.get(step.id)?.length ?? 0]),
  )
  const steps = new Map(workflow.steps.map((step) => [step.id, step]))
  const ordered = workflow.steps.filter((step) => remainingInputs.get(step.id) === 0)
  for (const step of ordered) {
    for (const edge of outgoing.get(step.id) ?? []) {
      const remaining = (remainingInputs.get(edge.target) ?? 0) - 1
      remainingInputs.set(edge.target, remaining)
      const target = steps.get(edge.target)
      if (remaining === 0 && target) {
        ordered.push(target)
      }
    }
  }
  return ordered
}

type WorkflowIssue =
  | { code: 'missingOutput'; step: Step; outcome: Outcome }
  | { code: 'unreachable' | 'noApprovedPath' | 'invalidField' | 'missingHumanApproval'; step: Step }
  | {
      code: 'invalidAssignment'
      step: Step
      reason: NonNullable<ReturnType<typeof approvalAssignmentIssue>>
    }

type PolicyWarning =
  | { code: 'highValueReview'; step: Step; amount: number }
  | { code: 'repeatRole'; step: Step; role: Role }
  | { code: 'repeatReviewer'; step: Step; reviewer: ReviewerId }
  | { code: 'unreachableBranch'; step: Step; outcome: Outcome }

interface PriorApprovals {
  roles: ReadonlySet<Role>
  reviewers: ReadonlySet<ReviewerId>
  singleRolePaths: ReadonlySet<Role | null>
}

function checkApprovalPolicy(workflow: Workflow, start: Step) {
  const warnings = new Map<string, PolicyWarning>()
  const ordered = orderSteps(workflow)
  const outgoing = Map.groupBy(workflow.transitions, (edge) => edge.source)
  const reviewersByStep = new Map(
    ordered.flatMap(({ id, config }) =>
      config.kind === 'approval' ? [[id, approvalReviewers(config)] as const] : [],
    ),
  )
  const usedBranches = new Set<string>()
  const reached = new Set<string>()
  const boundaries = new Set([1, HIGH_VALUE_AMOUNT])
  for (const { config } of ordered) {
    if (config.kind === 'condition') {
      boundaries.add(config.threshold)
    }
  }

  // 按拓扑顺序汇总同一金额下可到达节点的历史，避免枚举所有路线及投票组合。
  for (const amount of [...boundaries].sort((left, right) => left - right)) {
    const prior = new Map<string, PriorApprovals>([
      [start.id, { roles: new Set(), reviewers: new Set(), singleRolePaths: new Set([null]) }],
    ])
    for (const step of ordered) {
      const history = prior.get(step.id)
      if (!history) {
        continue
      }
      reached.add(step.id)
      const { config } = step
      if (
        config.kind === 'end' &&
        config.result === 'approved' &&
        amount >= HIGH_VALUE_AMOUNT &&
        history.singleRolePaths.size
      ) {
        const key = JSON.stringify(['highValueReview', step.id])
        if (!warnings.has(key)) {
          warnings.set(key, { code: 'highValueReview', step, amount })
        }
      }
      if (config.kind === 'approval') {
        if (history.roles.has(config.role)) {
          warnings.set(JSON.stringify(['repeatRole', step.id]), {
            code: 'repeatRole',
            step,
            role: config.role,
          })
        }
        for (const reviewer of reviewersByStep.get(step.id) ?? []) {
          if (history.reviewers.has(reviewer)) {
            warnings.set(JSON.stringify(['repeatReviewer', step.id, reviewer]), {
              code: 'repeatReviewer',
              step,
              reviewer,
            })
          }
        }
      }

      for (const edge of outgoing.get(step.id) ?? []) {
        if (
          config.kind === 'condition' &&
          edge.outcome !== amountOutcome(amount, config.threshold)
        ) {
          continue
        }
        usedBranches.add(transitionId(edge))
        const previous = prior.get(edge.target)
        const passedRole =
          config.kind === 'approval' && edge.outcome === 'approve' ? config.role : undefined
        // 会签驳回前可能有人已经投过通过票，人员级检查也要保留这些投票。
        const possibleApprovals =
          config.kind === 'approval' && (passedRole || config.quorum > 1)
            ? (reviewersByStep.get(step.id) ?? [])
            : []
        const singleRolePaths = passedRole
          ? [...history.singleRolePaths]
              .filter((role) => role === null || role === passedRole)
              .map(() => passedRole)
          : history.singleRolePaths
        prior.set(edge.target, {
          roles: new Set([
            ...(previous?.roles ?? []),
            ...history.roles,
            ...(passedRole ? [passedRole] : []),
          ]),
          reviewers: new Set([
            ...(previous?.reviewers ?? []),
            ...history.reviewers,
            ...possibleApprovals,
          ]),
          singleRolePaths: new Set([...(previous?.singleRolePaths ?? []), ...singleRolePaths]),
        })
      }
    }
  }

  for (const step of ordered) {
    if (step.config.kind === 'condition' && reached.has(step.id)) {
      for (const outcome of outputsFor(step)) {
        const id = transitionId({ source: step.id, outcome })
        if (!usedBranches.has(id)) {
          warnings.set(JSON.stringify(['unreachableBranch', id]), {
            code: 'unreachableBranch',
            step,
            outcome,
          })
        }
      }
    }
  }
  const approved = ordered.filter(
    ({ config }) => config.kind === 'end' && config.result === 'approved',
  )
  const issues: WorkflowIssue[] = approved.some(({ id }) => reached.has(id))
    ? []
    : [{ code: 'noApprovedPath', step: approved.at(0) ?? start }]
  return { issues, warnings: [...warnings.values()] }
}

export function validateWorkflow(workflow: Workflow, live?: WorkflowCapabilities) {
  const start = workflow.steps.find((step) => step.config.kind === 'start')
  if (!start) {
    return { valid: false, issues: [], warnings: [] } as const
  }
  const reachable = reachableFrom(start.id, workflow.transitions)
  const connected = new Set(workflow.transitions.map(transitionId))
  const issues: WorkflowIssue[] = []
  for (const step of workflow.steps) {
    if (!reachable.has(step.id)) {
      issues.push({ code: 'unreachable', step })
    }
    if (step.config.kind === 'approval') {
      const reason = approvalAssignmentIssue(step.config, live)
      if (reason) {
        issues.push({ code: 'invalidAssignment', step, reason })
      }
    }
    if (
      live &&
      step.config.kind === 'condition' &&
      !live.fields.includes(step.config.field ?? 'amount')
    ) {
      issues.push({ code: 'invalidField', step })
    }
    for (const outcome of outputsFor(step)) {
      if (!connected.has(transitionId({ source: step.id, outcome }))) {
        issues.push({ code: 'missingOutput', step, outcome })
      }
    }
  }
  if (issues.length) {
    return { valid: false, issues, warnings: [] }
  }
  if (live) {
    const approvedEnds = workflow.steps.filter(
      ({ config }) => config.kind === 'end' && config.result === 'approved',
    )
    if (!approvedEnds.length) {
      issues.push({ code: 'noApprovedPath', step: start })
    }
    const pathsWithoutApproval = reachableFrom(
      start.id,
      workflow.transitions.filter(({ outcome }) => outcome !== 'approve'),
    )
    for (const step of approvedEnds) {
      if (pathsWithoutApproval.has(step.id)) {
        issues.push({ code: 'missingHumanApproval', step })
      }
    }
    return { valid: issues.length === 0, issues, warnings: [] }
  }
  const policy = checkApprovalPolicy(workflow, start)
  return { valid: policy.issues.length === 0, ...policy }
}

export function amountOutcome(amount: number, threshold: number): 'atLeast' | 'below' {
  return amount >= threshold ? 'atLeast' : 'below'
}

export const exampleWorkflow: Workflow = {
  version: 3,
  steps: [
    { id: 'start', title: '', config: { kind: 'start' }, position: { x: 0, y: 0 } },
    {
      id: 'manager',
      title: '',
      config: {
        kind: 'approval',
        role: 'manager',
        assignment: { kind: 'people', ids: ['a'] },
        quorum: 1,
      },
      position: { x: 300, y: 0 },
    },
    {
      id: 'amount',
      title: '',
      config: { kind: 'condition', threshold: HIGH_VALUE_AMOUNT },
      position: { x: 600, y: 0 },
    },
    {
      id: 'finance',
      title: '',
      config: {
        kind: 'approval',
        role: 'finance',
        assignment: { kind: 'people', ids: ['b', 'c', 'd'] },
        quorum: 2,
      },
      position: { x: 900, y: 0 },
    },
    {
      id: 'rejected',
      title: '',
      config: { kind: 'end', result: 'rejected' },
      position: { x: 300, y: 314 },
    },
    {
      id: 'approved',
      title: '',
      config: { kind: 'end', result: 'approved' },
      position: { x: 900, y: 224 },
    },
  ],
  transitions: [
    { source: 'start', outcome: 'next', target: 'manager' },
    { source: 'manager', outcome: 'approve', target: 'amount' },
    { source: 'manager', outcome: 'reject', target: 'rejected' },
    { source: 'amount', outcome: 'atLeast', target: 'finance' },
    { source: 'amount', outcome: 'below', target: 'approved' },
    { source: 'finance', outcome: 'approve', target: 'approved' },
    { source: 'finance', outcome: 'reject', target: 'rejected' },
  ],
}
