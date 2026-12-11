import { transitionId, type Step, type Transition, type Workflow } from './workflow'

function compareByKey<T>(before: readonly T[], after: readonly T[], keyOf: (item: T) => string) {
  const left = new Map(before.map((item) => [keyOf(item), item]))
  const right = new Map(after.map((item) => [keyOf(item), item]))
  return [...new Set([...left.keys(), ...right.keys()])].flatMap((key) => {
    const previous = left.get(key)
    const next = right.get(key)
    return JSON.stringify(previous) === JSON.stringify(next)
      ? []
      : [{ key, before: previous, after: next }]
  })
}

export function compareWorkflows(before: Workflow, after: Workflow) {
  return {
    steps: compareByKey(before.steps, after.steps, (step: Step) => step.id),
    transitions: compareByKey(before.transitions, after.transitions, (edge: Transition) =>
      transitionId(edge),
    ),
  }
}
