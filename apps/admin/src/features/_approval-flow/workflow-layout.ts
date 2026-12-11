import { orderSteps, type Workflow } from './workflow'

export const NODE_WIDTH = 208
export const NODE_HEIGHT = 88

export function arrangeWorkflow(workflow: Workflow) {
  const ranks = new Map<string, number>()
  const incoming = Map.groupBy(workflow.transitions, (edge) => edge.target)
  const ordered = orderSteps(workflow)
  const start = workflow.steps.find(({ config }) => config.kind === 'start')
  const connected = new Set(start ? [start.id] : [])

  for (const step of ordered) {
    const inputs = incoming.get(step.id) ?? []
    if (inputs.some(({ source }) => connected.has(source))) {
      connected.add(step.id)
    }
    const depth = Math.max(0, ...inputs.map(({ source }) => (ranks.get(source) ?? 0) + 1))
    ranks.set(step.id, depth)
  }

  const xGap = NODE_WIDTH + 92
  const yGap = NODE_HEIGHT + 58
  const positions = new Map<string, { x: number; y: number }>()
  const groups = Map.groupBy(
    ordered.filter(({ id }) => connected.has(id)),
    ({ id }) => ranks.get(id) ?? 0,
  )
  for (const [depth, steps] of groups) {
    // 同一层保留原有上下顺序，使结果稳定并尽量延续手动排布。
    const sorted = steps.toSorted((left, right) => left.position.y - right.position.y)
    sorted.forEach((step, index) => positions.set(step.id, { x: depth * xGap, y: index * yGap }))
  }

  const firstFreeRow = Math.max(0, ...[...groups.values()].map((steps) => steps.length)) * yGap
  ordered
    .filter(({ id }) => !connected.has(id))
    .forEach((step, index) => {
      positions.set(step.id, {
        x: (index % 4) * xGap,
        y: firstFreeRow + Math.floor(index / 4) * yGap,
      })
    })
  return positions
}
