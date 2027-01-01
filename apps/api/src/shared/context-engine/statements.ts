import { z } from 'zod'

import type { ContextAssessment, ContextAssessmentInput, ContextEvidence } from '@verluma/contract'

import { assessNeeds, type Evidence, type Need } from '../context-needs.ts'

type Decision = ContextAssessment['decisions'][number]
type EvidenceItem = Pick<ContextAssessment['evidence'][number], 'id' | 'item' | 'background'>

interface Statement {
  subject: string
  scope: string
  condition: string
  quote: string
  observedAt: string
  validFrom?: string
  validTo?: string
  verdict: 'supports' | 'refutes' | 'conflict'
}

interface StatementPlan {
  subject: string
  scope: string
  goalVersion: number
  needs: readonly Need[]
  /** 诊断必须显式指定以本次观测或执行回执核实的根因需求。 */
  causeId?: string
  read: (item: Readonly<ContextEvidence>) => readonly Statement[]
}

/** 本地业务服务配置的确定性规则。不能由请求、资料正文或模型自行安装。 */
export interface StatementPolicy {
  version: string
  plan: (
    task: Readonly<Pick<ContextAssessmentInput, 'task' | 'query' | 'asOf'>>,
  ) => StatementPlan | undefined
}

export interface StatementProgram extends StatementPlan {
  version: string
}

const label = z
  .string()
  .min(1)
  .max(128)
  .refine((s) => s === s.trim() && s.isWellFormed() && !s.includes('\0'))
const reserved =
  /^(?:locate-|(?:inventory|calculation|enumeration|cause|selfExport|currentBusinessState)$)/u
const need = z.strictObject({
  id: label.refine((id) => !reserved.test(id)),
  accepts: z
    .array(z.enum(['document', 'observation', 'receipt']))
    .min(1)
    .max(3),
  proofs: z.array(z.array(label).min(1).max(12)).min(1).max(8).optional(),
  dependsOn: z.array(label).max(3).optional(),
  minimum: z.literal('exact').optional(),
  exhaustive: z.literal(false).optional(),
  query: z
    .string()
    .min(1)
    .max(512)
    .refine((s) => s.trim() === s && s.isWellFormed() && !s.includes('\0'))
    .optional(),
  onGap: z.enum(['stop', 'omitConclusion']),
})

const statement = z.strictObject({
  subject: label,
  scope: label,
  condition: label,
  quote: z.string().min(1).max(1_048_576),
  observedAt: z.iso.datetime({ offset: true }),
  validFrom: z.iso.datetime({ offset: true }).optional(),
  validTo: z.iso.datetime({ offset: true }).optional(),
  verdict: z.enum(['supports', 'refutes', 'conflict']),
})

export function prepareStatements(input: ContextAssessmentInput, policy?: StatementPolicy) {
  if (!policy || !['lookup', 'multiHop', 'diagnose'].includes(input.task)) {
    return undefined
  }
  try {
    const version = label.parse(policy.version)
    const raw = policy.plan({
      query: input.query,
      task: input.task,
      asOf: input.asOf && { ...input.asOf },
    })
    if (raw === undefined) {
      return undefined
    }
    const needs = z.array(need).min(1).max(4).parse(raw.needs)
    const ids = new Set(needs.map((item) => item.id))
    if (
      ids.size !== needs.length ||
      typeof raw.read !== 'function' ||
      needs.some((n) => n.dependsOn?.some((key) => !ids.has(key)))
    ) {
      return null
    }
    if (
      raw.causeId !== undefined &&
      !needs.some(
        (n) => n.id === raw.causeId && n.onGap === 'stop' && !n.accepts.includes('document'),
      )
    ) {
      return null
    }
    return {
      version,
      subject: label.parse(raw.subject),
      scope: label.parse(raw.scope),
      goalVersion: z.int().positive().parse(raw.goalVersion),
      needs,
      causeId: raw.causeId,
      read: raw.read,
    } satisfies StatementProgram
  } catch {
    return null
  }
}

function active(item: ContextEvidence, at: string) {
  return (
    (!item.validFrom || Temporal.Instant.compare(item.validFrom, at) <= 0) &&
    (!item.validTo || Temporal.Instant.compare(at, item.validTo) < 0)
  )
}

/** 先读原件，再由宿主绑定出处、种类和快照。规则只能收窄适用区间，不能把相关材料升级成业务回执。 */
export function judgeStatements(
  plan: StatementProgram,
  frame: { generation: string; validAt: string; knownAt: string },
  entries: readonly EvidenceItem[],
): Decision[] | undefined {
  try {
    const binding = {
      goalVersion: plan.goalVersion,
      ruleVersion: plan.version,
      generation: frame.generation,
    }
    const facts: Evidence[] = []
    const terms = plan.needs.map((n) => new Set(n.proofs?.flat() ?? [n.id]))
    for (const { id, item, background } of entries) {
      if (
        background ||
        item.reviewRequired ||
        item.precision !== 'exact' ||
        !active(item, frame.validAt)
      ) {
        continue
      }
      const kind = item.source === 'record' ? 'observation' : item.source
      if (!plan.needs.some((n) => n.accepts.includes(kind))) {
        continue
      }
      const readings = z
        .array(statement)
        .max(64)
        .parse(plan.read(structuredClone(item)))
      if (!readings.length) {
        continue
      }
      const lines = new Set(item.text.split(/\r?\n/u))
      for (const value of readings) {
        const { quote, ...claim } = value
        if (!quote.trim() || (quote !== item.text && !lines.has(quote))) {
          return undefined
        }
        for (const [index, n] of plan.needs.entries()) {
          if (terms[index]!.has(claim.condition) && n.accepts.includes(kind)) {
            facts.push({ ...binding, ...claim, id, kind, precision: item.precision, needId: n.id })
          }
        }
      }
    }
    return assessNeeds(plan.needs, facts, {
      ...binding,
      subject: plan.subject,
      scope: plan.scope,
      at: frame.validAt,
      knownAt: frame.knownAt,
      checked: plan.needs.map((n) => n.id),
    }).decisions
  } catch {
    return undefined
  }
}
