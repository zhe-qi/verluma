import { z } from 'zod'

import {
  BigIntStringSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
} from '#core/primitives'

import { ContextValidityFields } from '../../context-engine/management.ts'
import { ContextLocationSchema } from '../../context-engine/source.ts'

export * from '../../context-engine/source.ts'
export * from '../../context-engine/management.ts'
export * from '../../context-engine/assessment.ts'

function isDatabaseText(value: string) {
  return value.isWellFormed() && !value.includes('\0')
}

const nonEmptyText = NonEmptyStringSchema.refine(isDatabaseText, '文本含无效字符')

export const ContextRequestSchema = z.strictObject({
  version: z.literal(1),
  task: z.enum(['lookup', 'explainExport']),
  query: nonEmptyText.max(4096),
  collectionIds: z.array(UuidSchema).min(1).max(32).optional(),
  maxInputTokens: z.int().positive().optional(),
})
export type ContextRequest = z.infer<typeof ContextRequestSchema>

const citationRef = z
  .string()
  .min(1)
  .max(512)
  .refine(isDatabaseText, '引用含无效字符')
  .meta({ description: '不透明引用，打开时重新核验权限和原版本' })

export const ContextOpenInputSchema = z.strictObject({ ref: citationRef })
export type ContextOpenInput = z.infer<typeof ContextOpenInputSchema>

export const ContextReaderCatalogInputSchema = z.strictObject({
  cursor: UuidSchema.optional().meta({ description: '首屏省略，复读或翻页时沿用服务端凭据' }),
})
export type ContextReaderCatalogInput = z.infer<typeof ContextReaderCatalogInputSchema>

export const contextReaderPageSize = 5
export const ContextReaderCatalogSchema = z.strictObject({
  cursor: UuidSchema.meta({ description: '本页凭据，限当前会话，首屏起十分钟内有效' }),
  nextCursor: UuidSchema.optional(),
  items: z
    .array(
      z.strictObject({
        title: nonEmptyText.max(200),
        category: z.enum(['文本', '表格', '图片', '演示文稿', '文档']),
        ref: citationRef,
        revision: UuidSchema,
      }),
    )
    .max(contextReaderPageSize),
})
export type ContextReaderCatalog = z.infer<typeof ContextReaderCatalogSchema>

const span = z
  .strictObject({
    kind: z.literal('span'),
    headingPath: z.array(z.string()),
    startLine: z.int().positive(),
    endLine: z.int().positive(),
    startOffset: z.int().nonnegative(),
    endOffset: z.int().positive(),
  })
  .refine((s) => s.startLine <= s.endLine && s.startOffset < s.endOffset, '引用范围无效')

export const ContextEntrySchema = z.strictObject({
  id: z.string().min(1),
  basis: z.strictObject({
    kind: z.literal('document'),
    validFrom: IsoDateTimeSchema.optional(),
    validTo: IsoDateTimeSchema.optional(),
  }),
  text: z.string().min(1),
  citations: z
    .array(
      z.strictObject({
        ref: citationRef,
        revision: z.string().min(1),
        location: z.string().min(1),
        precision: z.literal('exact'),
        anchor: span,
        source: ContextLocationSchema.optional(),
      }),
    )
    .min(1),
})
export type ContextEntry = z.infer<typeof ContextEntrySchema>

const coverage = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('supported'), entryIds: z.array(z.string().min(1)).min(1) }),
  z.strictObject({
    status: z.literal('gap'),
    reason: z.enum(['notChecked', 'noEvidence', 'unavailable', 'conflict', 'budget']),
  }),
])

export const ContextViewSchema = z
  .strictObject({
    version: z.literal(1),
    runId: UuidSchema,
    degraded: z.boolean(),
    entries: z.array(ContextEntrySchema),
    coverage: z.array(z.strictObject({ needId: z.string().min(1), result: coverage })).min(1),
  })
  .refine(({ entries, coverage }) => {
    const ids = new Set(entries.map((entry) => entry.id))
    return (
      ids.size === entries.length &&
      new Set(coverage.map((need) => need.needId)).size === coverage.length &&
      coverage.every(({ needId, result }) => {
        if (needId === 'selfExport') {
          return result.status === 'gap' && result.reason === 'notChecked'
        }
        return result.status === 'gap' || result.entryIds.every((id) => ids.has(id))
      })
    )
  }, '条目或需求重复，或覆盖结果无效')
export type ContextView = z.infer<typeof ContextViewSchema>

export const ContextCreateDocumentInputSchema = z
  .strictObject({
    collectionId: UuidSchema.optional(),
    collectionName: nonEmptyText
      .max(200)
      .optional()
      .meta({ description: '在默认空间新建全员可读集合' }),
  })
  .refine(
    ({ collectionId, collectionName }) =>
      (collectionId === undefined) !== (collectionName === undefined),
    '请提供已有集合 ID 或新集合名称，二者只能选一项',
  )
export type ContextCreateDocumentInput = z.infer<typeof ContextCreateDocumentInputSchema>

export const ContextCreateDocumentOutputSchema = z.strictObject({
  collectionId: UuidSchema,
  documentId: UuidSchema,
})
export type ContextCreateDocumentOutput = z.infer<typeof ContextCreateDocumentOutputSchema>

export const ContextSubmitInputSchema = z.strictObject({
  ...ContextValidityFields,
  documentId: UuidSchema,
  requestKey: UuidSchema.meta({ description: '同一次提交重试时沿用的幂等键' }),
  title: nonEmptyText.max(200),
  // 原文的 UTF-8 字节偏移用于精确定位，禁止裁掉首尾空白。
  body: z.string().max(32_768).regex(/\S/, '正文不能为空').refine(isDatabaseText, '正文含无效字符'),
})
export type ContextSubmitInput = z.infer<typeof ContextSubmitInputSchema>

export const ContextSubmitOutputSchema = z.strictObject({
  revisionId: UuidSchema,
  buildId: UuidSchema,
  publishSeq: BigIntStringSchema.regex(/^[1-9]\d*$/, '发布序号必须为正整数'),
  created: z.boolean(),
})
export type ContextSubmitOutput = z.infer<typeof ContextSubmitOutputSchema>

export const ContextRevokeInputSchema = z.strictObject({
  documentId: UuidSchema,
  revisionId: UuidSchema,
})
export type ContextRevokeInput = z.infer<typeof ContextRevokeInputSchema>

export const ContextRevokeOutputSchema = z.strictObject({ revoked: z.boolean() })
export type ContextRevokeOutput = z.infer<typeof ContextRevokeOutputSchema>

export const ContextInspectInputSchema = z
  .strictObject({
    documentId: UuidSchema,
    buildId: UuidSchema,
    includeChunks: z.boolean(),
    pdfSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional()
      .meta({ description: '仅在读取分块时核验本地 PDF 原件摘要' }),
    after: z.int().min(0).max(2_147_483_647).optional(),
    limit: z.int().min(1).max(25).optional(),
  })
  .refine((input) => input.includeChunks || !input.pdfSha256, '核验原件必须读取分块')
export type ContextInspectInput = z.infer<typeof ContextInspectInputSchema>

const stage = z.strictObject({
  status: z.enum(['pending', 'running', 'retryable', 'failed', 'done']),
  attempt: z.int().nonnegative(),
})
export const ContextInspectOutputSchema = z
  .strictObject({
    revisionId: UuidSchema,
    pdfMatches: z.boolean().optional(),
    state: z.enum(['current', 'requested', 'superseded', 'withdrawn']),
    parse: stage,
    index: stage,
    search: z
      .strictObject({
        terms: z.enum(['pending', 'ready', 'outdated']),
        chunks: z.int().nonnegative(),
        tantivy: z
          .boolean()
          .meta({ description: '已配置持久化全文索引，副本按查询与预热进度更新' }),
        vector: z
          .strictObject({
            provider: z.enum(['siliconflow', 'bge']),
            model: z.string().min(1),
            version: z.string().min(1),
            dimensions: z.int().positive(),
            mode: z.enum(['auto', 'exact', 'hnsw']),
            allowed: z.boolean(),
            ready: z.int().nonnegative(),
            pending: z.int().nonnegative(),
            uncertain: z.int().nonnegative(),
            failed: z.int().nonnegative(),
            requests: z.int().nonnegative(),
            tokens: z.int().nonnegative(),
            elapsedMs: z.int().nonnegative(),
            costCny: z.string().regex(/^\d+(?:\.\d{1,8})?$/u),
          })
          .optional(),
      })
      .optional(),
    chunks: z
      .array(z.strictObject({ ordinal: z.int().nonnegative(), entry: ContextEntrySchema }))
      .max(25),
    oversized: z
      .strictObject({
        ordinal: z.int().nonnegative(),
        startOffset: z.int().nonnegative(),
        endOffset: z.int().positive(),
      })
      .optional(),
    next: z.int().nonnegative().optional(),
  })
  .refine(
    ({ oversized, chunks, next }) =>
      !oversized ||
      (chunks.length === 0 &&
        oversized.startOffset < oversized.endOffset &&
        (next === undefined || next === oversized.ordinal)),
    '超限片段只能独占一页，后续游标须与片段一致',
  )
export type ContextInspectOutput = z.infer<typeof ContextInspectOutputSchema>

const assemblyMode = z.enum(['ranked', 'layered'])

export const ContextTraceInputSchema = z
  .strictObject({
    request: ContextRequestSchema,
    replayId: UuidSchema.optional(),
    compare: z
      .strictObject({
        left: assemblyMode,
        right: assemblyMode,
        rightBytes: z.int().min(1).max(131072),
      })
      .optional(),
  })
  .refine(
    ({ request, replayId, compare }) =>
      !compare ||
      (!replayId &&
        request.maxInputTokens !== undefined &&
        request.maxInputTokens <= 131072 &&
        (compare.left !== compare.right || request.maxInputTokens !== compare.rightBytes)),
    '对比须指定两个不同的方案和有效预算，不能同时回放',
  )
export type ContextTraceInput = z.infer<typeof ContextTraceInputSchema>

export const ContextManifestSchema = z.strictObject({
  version: z.literal(1),
  backend: z.enum(['postgres-v2', 'tantivy-0.27', 'adapter']),
  segment: z.enum(['jieba-v2', 'icu-v2']),
  reranker: z.enum(['none', 'bge-v1', 'adapter', 'qwen3-8b']),
  assembly: assemblyMode,
  meter: z.literal('utf8-v1'),
  bytes: z.int().nonnegative(),
  retried: z.boolean(),
  retrieval: z
    .strictObject({
      needs: z.int().min(1).max(4),
      rewrites: z.int().min(0).max(2),
      candidates: z.int().nonnegative(),
      sources: z
        .strictObject({
          lexical: z.int().nonnegative(),
          disk: z.int().nonnegative(),
          vector: z.int().nonnegative(),
          warmed: z.int().nonnegative(),
          strategy: z.enum(['none', 'exact', 'hnsw', 'exactFallback']),
        })
        .optional(),
      fusion: z.enum(['rrf', 'weighted', 'normalized', 'none']),
      fallback: z.boolean(),
    })
    .optional(),
  stages: z.array(
    z.strictObject({
      stage: z.enum(['scope', 'search', 'rerank', 'verify', 'compile', 'dense']),
      elapsedMs: z.int().nonnegative(),
      status: z.enum(['ok', 'timeout', 'unavailable', 'capacity', 'changed', 'budget']),
    }),
  ),
  decisions: z.array(
    z.strictObject({
      rank: z.int().positive().optional(),
      score: z.number().optional(),
      denseRank: z.int().positive().optional(),
      denseScore: z.number().optional(),
      fusionRank: z.int().positive().optional(),
      fusionScore: z.number().optional(),
      rerankScore: z.number().optional(),
      position: z.int().positive(),
      delivered: z.int().positive().optional(),
      level: z.enum(['full', 'summary', 'budget']),
    }),
  ),
})
export type ContextManifest = z.infer<typeof ContextManifestSchema>
export const ContextTraceOutputSchema = z.strictObject({
  view: ContextViewSchema,
  manifest: ContextManifestSchema,
  replayId: UuidSchema.optional(),
  replayed: z.boolean(),
  comparison: z
    .strictObject({ view: ContextViewSchema, manifest: ContextManifestSchema })
    .optional(),
})
export type ContextTraceOutput = z.infer<typeof ContextTraceOutputSchema>

export const ContextAvailabilitySchema = z.strictObject({
  documentId: UuidSchema,
  enabled: z.boolean(),
})
export type ContextAvailability = z.infer<typeof ContextAvailabilitySchema>
