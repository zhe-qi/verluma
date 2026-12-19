import { tupleKey } from '#shared/tuple-key'
import { UuidSchema, type ApprovalGraph } from '@verluma/contract'

type Step = ApprovalGraph['steps'][number]
type Outcome = ApprovalGraph['transitions'][number]['outcome']
const outputs: Record<Step['config']['kind'], readonly Outcome[]> = {
  start: ['next'],
  approval: ['approve', 'reject'],
  condition: ['atLeast', 'below'],
  end: [],
}

/** 发布时校验单入口、端口完整性、可达性与环路。画布草稿允许保留未连线节点。 */
export function graphIssue(graph: ApprovalGraph, fields: readonly string[], organization: boolean) {
  const byId = new Map(graph.steps.map((step) => [step.id, step]))
  const starts = graph.steps.filter((step) => step.config.kind === 'start')
  if (byId.size !== graph.steps.length || starts.length !== 1) {
    return '流程节点编号必须唯一，且只能有一个开始节点'
  }
  for (const { config } of graph.steps) {
    if (config.kind === 'condition' && !fields.includes(config.field ?? 'amount')) {
      return '条件字段不在业务允许列表中'
    }
    if (config.kind !== 'approval') {
      continue
    }
    const { assignment, quorum } = config
    if (assignment.kind === 'organizationLeader' && (!organization || quorum !== 1)) {
      return '组织负责人不可用或票数超过一票'
    }
    if (assignment.kind === 'role' && !UuidSchema.safeParse(config.role).success) {
      return '角色指派需要有效的角色 ID'
    }
    if (
      assignment.kind === 'people' &&
      (new Set(assignment.ids).size !== assignment.ids.length || quorum > assignment.ids.length)
    ) {
      return '指派人员重复或同意票数超过人数'
    }
  }
  const edges = new Map<string, string>()
  for (const { source, target, outcome } of graph.transitions) {
    const from = byId.get(source)
    const port = tupleKey(source, outcome)
    if (
      !from ||
      !byId.has(target) ||
      target === starts[0]!.id ||
      !outputs[from.config.kind].includes(outcome) ||
      edges.has(port)
    ) {
      return '流程连线无效或输出端口重复'
    }
    edges.set(port, target)
  }
  const visited = new Set<string>(),
    visiting = new Set<string>()
  function visit(id: string): string | undefined {
    if (visiting.has(id)) {
      return '审批流程不能成环'
    }
    if (visited.has(id)) {
      return
    }
    visiting.add(id)
    for (const outcome of outputs[byId.get(id)!.config.kind]) {
      const target = edges.get(tupleKey(id, outcome))
      if (!target) {
        return '节点存在未连线的输出端口'
      }
      const issue = visit(target)
      if (issue) {
        return issue
      }
    }
    visiting.delete(id)
    visited.add(id)
  }
  const issue = visit(starts[0]!.id)
  if (issue) {
    return issue
  }
  if (visited.size !== byId.size) {
    return '存在从起点不可达的节点'
  }
  if (
    !graph.steps.some((step) => step.config.kind === 'end' && step.config.result === 'approved')
  ) {
    return '流程需要审批通过终点'
  }
  // 阻止配置错误使批准路径跳过所有人工同意；图为 DAG，同一节点的无同意历史只检查一次。
  const todo = [starts[0]!.id],
    checked = new Set<string>()
  while (todo.length) {
    const id = todo.pop()!
    if (checked.has(id)) {
      continue
    }
    checked.add(id)
    const config = byId.get(id)!.config
    if (config.kind === 'end' && config.result === 'approved') {
      return '批准结果至少需要一个审批节点同意'
    }
    for (const outcome of outputs[config.kind]) {
      if (outcome !== 'approve') {
        todo.push(edges.get(tupleKey(id, outcome))!)
      }
    }
  }
  return undefined
}

export type Traversal =
  | { kind: 'invalid'; message: string }
  | { kind: 'end'; result: 'approved' | 'rejected'; path: string[] }
  | {
      kind: 'wait'
      step: Step & { config: Extract<Step['config'], { kind: 'approval' }> }
      path: string[]
    }

/** 只读取快照中的分支字段，返回第一个待表决节点或终点。 */
export function traverse(
  graph: ApprovalGraph,
  fields: Readonly<Record<string, number>>,
  decisions: Readonly<Record<string, 'approve' | 'reject'>>,
  after?: { stepId: string; outcome: 'approve' | 'reject' },
): Traversal {
  const edge = (source: string, outcome: Outcome) =>
    graph.transitions.find((t) => t.source === source && t.outcome === outcome)?.target
  let id = after
    ? edge(after.stepId, after.outcome)
    : graph.steps.find((step) => step.config.kind === 'start')?.id
  const path: string[] = []
  while (id && path.length < graph.steps.length) {
    const step = graph.steps.find((item) => item.id === id)
    if (!step) {
      break
    }
    path.push(step.id)
    const config = step.config
    switch (config.kind) {
      case 'start':
        id = edge(step.id, 'next')
        break
      case 'condition': {
        const field = config.field ?? 'amount'
        const value = Object.hasOwn(fields, field) ? fields[field] : undefined
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return { kind: 'invalid', message: '业务快照缺少分支判断所需的数字字段' }
        }
        id = edge(step.id, value >= config.threshold ? 'atLeast' : 'below')
        break
      }
      case 'approval': {
        const decision = Object.hasOwn(decisions, step.id) ? decisions[step.id] : undefined
        if (!decision) {
          return { kind: 'wait', step: { ...step, config }, path }
        }
        id = edge(step.id, decision)
        break
      }
      case 'end':
        return { kind: 'end', result: config.result, path }
    }
  }
  return { kind: 'invalid', message: '流程快照缺少有效的后续节点' }
}

/** 仅当剩余所有人同意也无法达标时才驳回。 */
export function tallyVotes(quorum: number, approved: number, remaining: number) {
  if (approved >= quorum) {
    return 'approved'
  }
  if (approved + remaining < quorum) {
    return 'rejected'
  }
  return 'active'
}
