export type TemplateStatus = 'draft' | 'published' | 'archived'

export interface TemplateRecord {
  readonly code: string
  readonly status: TemplateStatus
}

/**
 * 样板状态跃迁唯一真理源：条件原子 SQL 谓词与壳层 409 判定共用此表。
 * 只登记合法跃迁，非法组合一律视为冲突。
 */
export const TEMPLATE_TRANSITIONS = {
  draft: ['published'],
  published: ['archived'],
  archived: [],
} as const satisfies Record<TemplateStatus, readonly TemplateStatus[]>

/** 黄金样板状态跃迁决策（语义化 Discriminated Union，由壳层做穷尽错误映射） */
export type TemplateTransitionDecision =
  | { readonly kind: 'allowed'; readonly next: TemplateRecord }
  | { readonly kind: 'empty_code' }
  | {
      readonly kind: 'invalid_transition'
      readonly from: TemplateStatus
      readonly to: TemplateStatus
    }

/**
 * 黄金样板纯函数核心（`logic.ts`）：
 * 仅包含无副作用的业务规则计算与输入规范化，不依赖数据库或 Effect，便于快速单测。
 */
export function normalizeTemplateCode(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
}

export function evaluateTemplateTransition(
  record: TemplateRecord,
  nextStatus: TemplateStatus,
): TemplateTransitionDecision {
  const normalizedCode = normalizeTemplateCode(record.code)
  if (normalizedCode.length === 0) {
    return { kind: 'empty_code' }
  }

  const allowedTransitions: readonly TemplateStatus[] = TEMPLATE_TRANSITIONS[record.status]
  if (allowedTransitions.includes(nextStatus)) {
    return { kind: 'allowed', next: { code: normalizedCode, status: nextStatus } }
  }

  return { kind: 'invalid_transition', from: record.status, to: nextStatus }
}
