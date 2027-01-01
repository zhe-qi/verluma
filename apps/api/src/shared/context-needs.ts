// 需求和裁决由服务端构造。模型、用户输入或相似度分数都不能直接转成支持或否定。
type Kind = 'document' | 'observation' | 'receipt' | 'memory'
type Precision = 'exact' | 'approximate' | 'document'

export interface Need {
  id: string
  accepts: readonly Kind[]
  onGap: 'stop' | 'omitConclusion'
  /** 至少有一套完整证明。套内各条件都要成立，条件名可在多套之间复用。 */
  proofs?: readonly (readonly string[])[]
  dependsOn?: readonly string[]
  minimum?: Precision
  exhaustive?: boolean
  query?: string
}

interface Binding {
  subject: string
  scope: string
  goalVersion: number
  generation?: string
  ruleVersion?: string
}

export interface EvidenceFrame extends Binding {
  at: string
  /** 回看过去时，证据的获知时点可晚于生效时点。 */
  knownAt?: string
  /** 已完成查询但没有可用证据时仍需区分未查和未知。 */
  checked?: readonly string[]
}

export interface Evidence extends Binding {
  id: string
  needId: string
  condition: string
  kind: Kind
  verdict: 'supports' | 'refutes' | 'relevant' | 'conflict'
  precision: Precision
  observedAt: string
  validFrom?: string
  validTo?: string
  complete?: boolean
  invalidated?: boolean
}

export interface NeedDecision {
  needId: string
  state: 'unchecked' | 'partial' | 'supported' | 'refuted' | 'conflict' | 'unknown' | 'stale'
  evidenceIds: string[]
  missing: string[]
  blocked: boolean
}

const precision = { document: 0, approximate: 1, exact: 2 } satisfies Record<Precision, number>

function current(item: Evidence, frame: EvidenceFrame, exhaustive: boolean) {
  if (
    item.invalidated ||
    item.subject !== frame.subject ||
    item.scope !== frame.scope ||
    item.goalVersion !== frame.goalVersion ||
    item.ruleVersion !== frame.ruleVersion ||
    ((exhaustive || item.kind === 'document' || item.generation !== undefined) &&
      item.generation !== frame.generation)
  ) {
    return false
  }
  const at = Temporal.Instant.from(frame.at)
  return (
    Temporal.Instant.compare(item.observedAt, frame.knownAt ?? at) <= 0 &&
    (item.validFrom === undefined || Temporal.Instant.compare(item.validFrom, at) <= 0) &&
    (item.validTo === undefined || Temporal.Instant.compare(at, item.validTo) < 0)
  )
}

function decide(need: Need, evidence: readonly Evidence[], frame: EvidenceFrame): NeedDecision {
  const proofs = need.proofs ?? [[need.id]]
  const conditions = new Set(proofs.flat())
  const candidates = evidence.filter(
    (item) =>
      item.needId === need.id && conditions.has(item.condition) && need.accepts.includes(item.kind),
  )
  const usable = candidates.filter((item) => current(item, frame, !!need.exhaustive))
  const supporters = new Set<string>()
  const detractors = new Set<string>()
  let conflict = false
  for (const item of usable) {
    if (item.verdict === 'conflict') {
      conflict = true
    }
    if (precision[item.precision] < precision[need.minimum ?? 'exact']) {
      continue
    }
    if (item.verdict === 'refutes') {
      detractors.add(item.condition)
    }
    if (item.verdict === 'supports' && (!need.exhaustive || (item.complete && frame.generation))) {
      supporters.add(item.condition)
    }
  }
  const possible = proofs.filter((set) => set.length && !set.some((key) => detractors.has(key)))
  const missing = possible
    .map((set) => set.filter((key) => !supporters.has(key)))
    .sort((a, b) => a.length - b.length)[0]
  let state: NeedDecision['state']
  if (conflict || [...detractors].some((key) => supporters.has(key))) {
    state = 'conflict'
  } else if (!proofs.length || proofs.some((set) => !set.length)) {
    state = 'unknown'
  } else if (!possible.length) {
    state = 'refuted'
  } else if (missing?.length === 0) {
    state = 'supported'
  } else if (usable.length) {
    state = 'partial'
  } else if (candidates.length) {
    state = 'stale'
  } else if (frame.checked?.includes(need.id) || evidence.some((item) => item.needId === need.id)) {
    state = 'unknown'
  } else {
    state = 'unchecked'
  }
  return {
    needId: need.id,
    state,
    evidenceIds: [...new Set(usable.map((item) => item.id))],
    missing:
      state === 'supported' || state === 'refuted' ? [] : missing?.length ? missing : [need.id],
    blocked: need.onGap === 'stop' && state !== 'supported',
  }
}

/** 按依赖重算。未声明的依赖和环均无法提供证明，不能让另一个已满足的条件绕过。 */
export function assessNeeds(
  needs: readonly Need[],
  evidence: readonly Evidence[],
  frame: EvidenceFrame,
) {
  const index = new Map(needs.map((need) => [need.id, need]))
  if (index.size !== needs.length) {
    throw new Error('需求标识重复')
  }
  const resolved = new Map<string, NeedDecision>()
  const active = new Set<string>()
  function evaluate(need: Need): NeedDecision {
    const prior = resolved.get(need.id)
    if (prior) {
      return prior
    }
    active.add(need.id)
    const dependencies = (need.dependsOn ?? []).filter((id) => {
      const dependency = index.get(id)
      return !dependency || active.has(id) || evaluate(dependency).state !== 'supported'
    })
    active.delete(need.id)
    const result = decide(need, evidence, frame)
    if (dependencies.length && result.state !== 'conflict' && result.state !== 'refuted') {
      if (result.state === 'supported') {
        result.state = 'partial'
      }
      result.missing = [...new Set([...dependencies, ...result.missing])]
      result.blocked = need.onGap === 'stop'
    }
    resolved.set(need.id, result)
    return result
  }
  const decisions = needs.map(evaluate)
  return {
    decisions,
    blocked: decisions.some((decision) => decision.blocked),
    missing: [...new Set(decisions.flatMap((decision) => decision.missing))],
  }
}
