import { z } from 'zod'

import { IsoDateTimeSchema, NonEmptyStringSchema, UuidSchema } from '#core/primitives'

import { ContextEnumerationSchema, ContextSelectionSchema } from './enumeration.ts'
import { ContextLocationSchema } from './source.ts'

const text = NonEmptyStringSchema.max(4096).refine(
  (s) => s.isWellFormed() && !s.includes('\0'),
  '文本含无效字符',
)
const reference = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.isWellFormed() && !s.includes('\0'), '引用无效')
const version = z.string().min(1).max(256)
const count = z.int().nonnegative()
const amount = z.string().regex(/^(?:0|[1-9]\d{0,6})(?:\.\d{1,8})?$/, '金额最多含八位小数')
const task = z.enum([
  'lookup',
  'multiHop',
  'summary',
  'enumerate',
  'statistics',
  'diagnose',
  'explainExport',
  'resume',
])
export const ContextAsOfSchema = z.strictObject({
  validAt: IsoDateTimeSchema.meta({ description: '业务有效时刻' }),
  knownAt: IsoDateTimeSchema.optional().meta({ description: '获知时刻，省略时按当前已知信息追溯' }),
})
const measure = z.strictObject({
  operation: z.enum(['sum', 'average', 'count']),
  column: ContextSelectionSchema.shape.column,
  unit: text.max(32),
  scale: z.int().min(0).max(8),
  filter: ContextSelectionSchema.shape.filter,
})
const budget = z.strictObject({
  maxBytes: z.int().min(128).max(1_048_576).optional(),
  maxTokens: z.int().positive().max(1_048_576).optional(),
  historyTokens: count.max(1_048_576).optional(),
  toolTokens: count.max(1_048_576).optional(),
  outputTokens: count.max(1_048_576).optional(),
  deadlineMs: z.int().min(1).max(60000).optional(),
  candidates: z.int().positive().max(1024).optional(),
  rounds: z.int().positive().max(3).optional(),
  maxCostCny: amount.optional(),
})

/** 调用者最多补充四个待查方面。支持性结论和业务必备条件只能由服务端确定。 */
export const ContextAssessmentInputSchema = z
  .strictObject({
    version: z.literal(2),
    task,
    query: text,
    collectionIds: z.array(UuidSchema).min(1).max(32).optional(),
    aspects: z.array(text.max(512)).min(1).max(4).optional(),
    asOf: ContextAsOfSchema.optional(),
    measure: measure.optional(),
    selection: ContextSelectionSchema.optional(),
    previousGeneration: version.optional(),
    cursor: UuidSchema.optional().meta({
      description: '继续已核验的全量扫描。游标只限定进度，不携带授权',
    }),
    budget: budget.optional(),
    cloudRetrieval: z.enum(['qwen', 'qwen-rerank']).optional().meta({
      description: '本次允许向硅基流动提交原问向量化，可另选获准候选的精排。须设置本次总费用上限',
    }),
    generate: z
      .boolean()
      .optional()
      .meta({ description: '只请求从已获外发授权的文字中选取逐字原文，默认关闭' }),
  })
  .refine(
    (request) =>
      !request.cloudRetrieval ||
      (!!request.budget?.maxCostCny &&
        !request.asOf &&
        !request.cursor &&
        !['summary', 'enumerate', 'statistics'].includes(request.task)),
    '云端检索仅支持设置费用上限的当前定位任务，全量清点不使用近似召回',
  )
  .refine(
    (request) => (request.task === 'statistics') === !!request.measure,
    '统计任务必须明确计算口径，其他任务不接受统计参数',
  )
  .refine(
    (request) => !request.selection || request.task === 'enumerate',
    '只有枚举任务允许选择明细列',
  )
  .refine(
    (request) =>
      !request.cursor ||
      (!request.generate && ['enumerate', 'summary', 'statistics'].includes(request.task)),
    '只有本地全量扫描允许续查',
  )
export type ContextAssessmentInput = z.infer<typeof ContextAssessmentInputSchema>

export const ContextEvidenceOpenSchema = z.strictObject({ ref: reference })
export type ContextEvidenceOpen = z.infer<typeof ContextEvidenceOpenSchema>

const range = z
  .strictObject({
    first: z.int().positive(),
    last: z.int().positive(),
    fromByte: count,
    toByte: z.int().positive(),
  })
  .refine((row) => row.first <= row.last && row.fromByte < row.toByte, '引用范围无效')

// 独立系统可以用记录、时间轴或原生定位，不要求数据库键或行号。
const address = z.strictObject({
  label: text,
  kind: z.enum(['text', 'page', 'cells', 'record', 'time', 'element']),
  range: range.optional(),
  headingPath: z.array(z.string().max(4096)).max(64).optional(),
  source: ContextLocationSchema.optional(),
})
export const ContextEvidenceSchema = z
  .strictObject({
    ref: reference,
    documentKey: version
      .optional()
      .meta({ description: '来源内部稳定的文档身份。分块统计时必须提供，不能只依赖局部修订号' }),
    revision: version,
    source: z.enum(['document', 'record', 'observation', 'receipt']),
    title: text,
    text: z
      .string()
      .min(1)
      .max(1_048_576)
      .refine((s) => s.isWellFormed() && !s.includes('\0')),
    locations: z.array(address).min(1).max(128),
    precision: z.enum(['exact', 'approximate', 'document']),
    reviewRequired: z.boolean(),
    validFrom: IsoDateTimeSchema.optional(),
    validTo: IsoDateTimeSchema.optional(),
  })
  .refine(
    (entry) => entry.reviewRequired || !entry.locations.some((loc) => loc.source?.reviewRequired),
    '引用中包含需人工复核的区域',
  )
export type ContextEvidence = z.infer<typeof ContextEvidenceSchema>

const id = z.string().regex(/^E[1-9]\d*$/)
const state = z.enum([
  'unchecked',
  'partial',
  'supported',
  'refuted',
  'conflict',
  'unknown',
  'stale',
])
const decision = z.strictObject({
  needId: text,
  state,
  evidenceIds: z.array(id),
  missing: z.array(text),
  blocked: z.boolean(),
})
const cost = z.strictObject({
  model: text,
  purpose: z.enum(['generate', 'embed', 'rerank']),
  inputBytes: count.optional(),
  repair: z.boolean().optional(),
  input: count,
  cached: count,
  output: count,
  elapsedMs: count,
  costCny: amount,
})
const calculation = z.strictObject({
  operation: measure.shape.operation,
  value: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  column: measure.shape.column,
  filter: measure.shape.filter,
  unit: text,
  scale: count,
  rounding: z.literal('half-even'),
  denominator: count,
  inputs: z.array(
    z.strictObject({
      evidenceId: id,
      sheet: z
        .string()
        .min(1)
        .max(200)
        .refine((s) => !!s.trim() && s.isWellFormed() && !s.includes('\0')),
      row: z.int().positive(),
      value: z.string(),
    }),
  ),
})
const gap = z.enum([
  'noEvidence',
  'partialScope',
  'sourceChanged',
  'time',
  'budget',
  'conflict',
  'review',
  'unavailable',
  'notChecked',
  'notExhaustive',
  'incompatible',
  'externalDisabled',
  'invalidAnswer',
  'ambiguous',
  'missingReference',
])
export const ContextAssessmentSchema = z
  .strictObject({
    version: z.literal(2),
    runId: UuidSchema,
    task,
    status: z.enum(['evidence', 'partial', 'unknown', 'conflict', 'stale', 'unavailable']),
    generation: version,
    validAt: IsoDateTimeSchema,
    knownAt: IsoDateTimeSchema,
    recheckAt: IsoDateTimeSchema.optional(),
    rules: version,
    evidence: z.array(
      z.strictObject({ id, item: ContextEvidenceSchema, background: z.literal(true).optional() }),
    ),
    decisions: z.array(decision),
    gaps: z.array(gap),
    blocked: z.boolean(),
    next: z.enum(['stop', 'clarify', 'verify', 'retry', 'readBusinessState', 'continueBatch']),
    continuation: UuidSchema.optional(),
    inventory: z
      .strictObject({ visible: count, processed: count, complete: z.boolean() })
      .optional(),
    calculation: calculation.optional(),
    enumeration: ContextEnumerationSchema.optional(),
    extracts: z.array(z.strictObject({ evidenceId: id, quote: z.string().min(1) })),
    trace: z.array(
      z.strictObject({
        reason: z.enum([
          'query',
          'aspect',
          'reference',
          'related',
          'exceptions',
          'inventory',
          'adapter',
        ]),
        candidates: count,
        added: count,
        elapsedMs: count,
      }),
    ),
    meter: z.strictObject({
      bytes: count,
      inputTokens: count,
      reservedTokens: count,
      tokenizer: z.enum(['upperBound', 'model']),
      candidates: count,
      rounds: count,
      elapsedMs: count,
      sources: z
        .strictObject({
          lexical: count,
          disk: count,
          vector: count,
          warmed: count,
          strategy: z.enum(['none', 'exact', 'hnsw', 'exactFallback']),
        })
        .optional(),
      calls: z.array(cost),
      costCny: amount,
      outstandingCny: amount.optional(),
      fallback: z.boolean(),
    }),
  })
  .refine((packet) => {
    const entries = new Map(packet.evidence.map(({ id, item }) => [id, item]))
    const { calculation, enumeration } = packet
    const inventory = packet.inventory
    return (
      !!packet.continuation === (packet.next === 'continueBatch') &&
      (!inventory ||
        (inventory.processed <= inventory.visible &&
          inventory.processed === entries.size &&
          (!inventory.complete || inventory.processed === inventory.visible))) &&
      (!enumeration ||
        (packet.task === 'enumerate' &&
          inventory?.complete &&
          entries.size > 0 &&
          enumeration.items.every((item) =>
            item.locations.every((loc) => entries.has(loc.evidenceId)),
          ))) &&
      (!calculation ||
        (packet.task === 'statistics' &&
          inventory?.complete &&
          calculation.denominator === calculation.inputs.length &&
          (calculation.denominator > 0 || calculation.operation === 'count') &&
          calculation.inputs.every(({ evidenceId }) => entries.has(evidenceId)))) &&
      (packet.status !== 'evidence' ||
        (entries.size > 0 &&
          !packet.blocked &&
          packet.decisions.length > 0 &&
          packet.decisions.every((d) => d.state === 'supported' || d.state === 'refuted') &&
          (packet.task !== 'statistics' || calculation !== undefined) &&
          (packet.task !== 'enumerate' || enumeration !== undefined))) &&
      new Set(packet.extracts.map((e) => e.evidenceId)).size === packet.extracts.length &&
      new Set(packet.decisions.map((n) => n.needId)).size === packet.decisions.length &&
      entries.size === packet.evidence.length &&
      new Set(packet.evidence.map(({ item }) => item.ref)).size === packet.evidence.length &&
      packet.decisions.every(
        (need) =>
          need.evidenceIds.every((ref) => entries.has(ref)) &&
          (!['supported', 'refuted', 'conflict'].includes(need.state) ||
            need.evidenceIds.length > 0),
      ) &&
      packet.extracts.every(({ evidenceId, quote }) => {
        const item = entries.get(evidenceId)
        return item?.precision === 'exact' && !item.reviewRequired && item.text === quote
      }) &&
      (!packet.decisions.some((need) => need.blocked) || packet.blocked)
    )
  }, '证据、原文、计算范围或依赖状态不一致')
export type ContextAssessment = z.infer<typeof ContextAssessmentSchema>
