export function transitionSources<State extends string>(
  transitions: Record<State, readonly State[]>,
  target: State,
): readonly State[] {
  return (Object.keys(transitions) as State[]).filter((from) => transitions[from].includes(target))
}
