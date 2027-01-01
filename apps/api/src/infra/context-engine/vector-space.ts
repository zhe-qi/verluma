import { hash } from 'node:crypto'
import { isAbsolute } from 'node:path'

import { z } from 'zod'

import { localEmbeddings, type EmbeddingProvider } from './embeddings.ts'
import {
  authorizedRetrieval,
  modelNames,
  ModelCallError,
  retrievalTarget,
  verifiedRetrievalUsage,
  type ModelProvider,
  type CallUsage,
} from './models.ts'

const options = {
  mode: z.enum(['auto', 'exact', 'hnsw']).default('auto'),
  efSearch: z.int().min(8).max(1000).default(100),
  maxScanTuples: z.int().min(100).max(500_000).default(20_000),
  minScore: z.number().min(-1).max(1).default(0),
  concurrency: z.int().min(1).max(4).default(1),
}
const path = z.string().refine(isAbsolute)
export const vectorSettings = z.discriminatedUnion('provider', [
  z.strictObject({
    ...options,
    provider: z.literal('siliconflow'),
    // 供应商若复用别名，部署方按实测发布批次显式换版，旧向量绝不跨版复用。
    revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u),
    batchSize: z.int().min(1).max(32).default(16),
  }),
  z.strictObject({
    ...options,
    provider: z.literal('bge'),
    python: path,
    script: path,
    models: path,
    batchSize: z.int().min(1).max(64).default(16),
    timeoutMs: z.int().min(1).max(120000).optional(),
    threads: z.int().min(1).max(4).optional(),
  }),
])
type Settings = z.infer<typeof vectorSettings>
export interface VectorSpace {
  readonly id: string
  readonly provider: Settings['provider']
  readonly model: string
  readonly version: string
  readonly dimensions: number
  readonly normalization: 'l2'
  readonly mode: Settings['mode']
  readonly efSearch: number
  readonly maxScanTuples: number
  readonly minScore: number
  readonly batchSize: number
  readonly concurrency: number
  readonly local?: EmbeddingProvider
}

export function openVectorSpace(settings: Settings): VectorSpace {
  const { provider, mode, efSearch, maxScanTuples, minScore, concurrency, batchSize } = settings
  const local =
    settings.provider === 'bge'
      ? localEmbeddings({
          python: settings.python,
          script: settings.script,
          models: settings.models,
          batchSize,
          timeoutMs: settings.timeoutMs,
          threads: settings.threads,
        })
      : undefined
  const version =
    settings.provider === 'siliconflow' ? 'text-v1-' + settings.revision : local!.version
  const model = local?.model ?? modelNames.embed
  const dimensions = local?.dimensions ?? retrievalTarget.dimensions
  const normalization = 'l2'
  const id = hash('sha256', JSON.stringify([provider, model, version, dimensions, normalization]))
  return Object.freeze({
    id,
    provider,
    model,
    version,
    dimensions,
    normalization,
    mode,
    efSearch,
    maxScanTuples,
    minScore,
    batchSize,
    concurrency,
    local,
  })
}

export interface Encoded {
  vectors: number[][]
  tokens: number
  truncated: number
  elapsedMs: number
  costCny: string
  usage?: CallUsage
}

function normalize(vectors: readonly number[][], size: number, dimensions: number) {
  if (!Array.isArray(vectors) || vectors.length !== size) {
    throw new Error('向量数量不符')
  }
  return Array.from(vectors, (v) => {
    if (!Array.isArray(v) || v.length !== dimensions || !v.every(Number.isFinite)) {
      throw new Error('向量维度或数值不符')
    }
    const norm = Math.hypot(...v)
    if (!Number.isFinite(norm) || norm === 0) {
      throw new Error('向量长度无效')
    }
    return v.map((x) => x / norm)
  })
}

export async function encodeVectors(
  space: VectorSpace,
  models: ModelProvider | undefined,
  purpose: 'document' | 'query',
  texts: readonly string[],
  signal: AbortSignal,
): Promise<Encoded> {
  if (
    !texts.length ||
    texts.length > space.batchSize ||
    (purpose === 'query' && texts.length !== 1)
  ) {
    throw new ModelCallError('0')
  }
  if (space.provider === 'bge') {
    const local = space.local
    if (
      !local ||
      local.version !== space.version ||
      local.model !== space.model ||
      local.dimensions !== space.dimensions
    ) {
      throw new ModelCallError('0')
    }
    const output = await local.embed(purpose, texts, signal)
    return { ...output, vectors: normalize(output.vectors, texts.length, space.dimensions) }
  }
  if (
    space.model !== modelNames.embed ||
    space.dimensions !== retrievalTarget.dimensions ||
    !models?.embed ||
    !authorizedRetrieval(models)
  ) {
    throw new ModelCallError('0')
  }
  const { value, usage } = await models.embed(texts, signal)
  if (!verifiedRetrievalUsage('embed', texts.length, usage)) {
    throw new Error('向量计量回执无效')
  }
  try {
    return {
      vectors: normalize(value, texts.length, space.dimensions),
      tokens: usage.input,
      truncated: 0,
      elapsedMs: usage.elapsedMs,
      costCny: usage.costCny,
      usage,
    }
  } catch {
    throw new ModelCallError('0', usage)
  }
}
