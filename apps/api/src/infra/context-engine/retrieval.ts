import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { Effect } from 'effect'
import { z } from 'zod'

import { openDiskIndex, type DiskIndex } from './disk-index.ts'
import { openVectorSpace, vectorSettings, type VectorSpace } from './vector-space.ts'

type Scorer = (
  query: string,
  documents: string[],
  signal: AbortSignal,
) => Promise<readonly number[]>

// 一条分数严格对应输入中的一个序号。这个端口不接受新正文、来源键或授权判断。
export interface RetrievalPolicy {
  readonly capacity: number
  readonly disk?: DiskIndex
  readonly vectors?: VectorSpace
  readonly search?: Scorer
  readonly dense?: Scorer
  readonly rerank?: Scorer
  readonly rewrite?: (query: string) => readonly string[]
  readonly backend?: 'tantivy-0.27' | 'adapter'
  readonly reranker?: 'bge-v1' | 'adapter'
  readonly minScore?: number
  readonly assembly?: 'ranked' | 'layered'
  readonly traceDecisions?: boolean
  readonly fusion?: 'rrf' | 'weighted' | 'normalized'
  readonly lexicalWeight?: number
}

export const scoreRetrieval = Effect.fn('context-engine.score')(function* (
  score: Scorer,
  query: string,
  documents: string[],
  deadline: number | undefined,
) {
  const remaining = deadline === undefined ? undefined : Math.floor(deadline - performance.now())
  if (remaining !== undefined && remaining < 1) {
    return yield* Effect.fail('budget' as const)
  }
  const size = documents.length
  const run = Effect.tryPromise({
    try: async (signal) => {
      const result = await score(query, documents, signal)
      if (
        !Array.isArray(result) ||
        result.length !== size ||
        !Array.from(result).every(Number.isFinite)
      ) {
        throw new Error('检索响应无效')
      }
      return [...result]
    },
    catch: (error) =>
      error instanceof Error && error.message === '检索超时'
        ? ('timeout' as const)
        : ('unavailable' as const),
  })
  return yield* remaining === undefined
    ? run
    : run.pipe(
        Effect.timeoutOrElse({
          duration: remaining,
          orElse: () => Effect.fail('timeout' as const),
        }),
      )
})

const path = z.string().refine(isAbsolute)
const pythonModel = z.strictObject({ python: path, script: path, models: path })
const settings = z
  .strictObject({
    tantivy: path.optional(),
    indexDirectory: path.optional(),
    vectors: vectorSettings.optional(),
    resident: z.boolean().default(false),
    dense: pythonModel.extend({ minScore: z.number().min(-1).max(1) }).optional(),
    reranker: pythonModel.optional(),
    timeoutMs: z.int().min(1).max(15000).default(4000),
    traceDecisions: z.boolean().default(false),
    assembly: z.enum(['ranked', 'layered']).default('ranked'),
    fusion: z.enum(['rrf', 'weighted', 'normalized']).default('rrf'),
    lexicalWeight: z.number().min(0).max(1).default(0.5),
  })
  .refine((v) => !v.resident || !!v.tantivy)
  .refine((v) => !v.indexDirectory || (!!v.tantivy && !v.resident && !v.dense))
  .refine(
    (v) =>
      !v.vectors ||
      (!v.dense &&
        (!v.tantivy || !!v.indexDirectory) &&
        (!v.reranker || v.vectors.provider === 'bge')),
  )

type Worker = ChildProcessByStdio<Writable, Readable, null>
// 每个进程同时只处理一条输入，禁止串读。常驻进程只保留最后一个精确匹配的快照，空闲 60 秒释放。
function adapter(file: string, args: string[], timeoutMs: number, reuse: boolean) {
  const workers = new Set<Worker>()
  const idle = new Set<Worker>()
  const expiry = new Map<Worker, NodeJS.Timeout>()
  function removeIdle(child: Worker) {
    clearTimeout(expiry.get(child))
    expiry.delete(child)
    idle.delete(child)
  }
  function stop(child: Worker) {
    removeIdle(child)
    workers.delete(child)
    child.kill('SIGKILL')
  }
  function acquire() {
    const available = idle.values().next().value
    if (available) {
      removeIdle(available)
      return available
    }
    if (workers.size >= 2) {
      throw new Error('检索资源忙')
    }
    const child = spawn(file, args, { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
    workers.add(child)
    child.once('close', () => {
      workers.delete(child)
      removeIdle(child)
    })
    child.on('error', () => stop(child))
    child.stdin.on('error', () => stop(child))
    return child
  }
  function score(query: string, documents: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    const requestId = reuse ? randomUUID() : undefined
    const input = JSON.stringify({ version: 1, query, documents, requestId }) + '\n'
    if (Buffer.byteLength(input) > 8 * 1024 * 1024) {
      throw new Error('检索输入超限')
    }
    const child = acquire()
    return new Promise<number[]>((resolve, reject) => {
      let output = ''
      let bytes = 0
      const timer = setTimeout(() => fail('检索超时'), timeoutMs)
      const abort = () => fail('检索中止')
      const closed = () => fail('检索失败')
      function clear() {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        child.off('close', closed)
        child.stdout.off('data', read)
      }
      function fail(reason: string) {
        clear()
        stop(child)
        reject(new Error(reason))
      }
      function read(chunk: Buffer) {
        bytes += chunk.byteLength
        if (bytes > 16384) {
          fail('检索响应超限')
          return
        }
        output += chunk.toString('utf8')
        if (!output.includes('\n')) {
          return
        }
        try {
          const result = z
            .strictObject({
              version: z.literal(1),
              requestId: requestId ? z.literal(requestId) : z.undefined().optional(),
              scores: z.array(z.number()).length(documents.length),
            })
            .parse(JSON.parse(output))
          clear()
          if (reuse) {
            idle.add(child)
            expiry.set(child, setTimeout(() => stop(child), 60_000).unref())
          } else {
            stop(child)
          }
          resolve(result.scores)
        } catch {
          fail('检索响应无效')
        }
      }
      child.once('close', closed)
      child.stdout.on('data', read)
      signal.addEventListener('abort', abort, { once: true })
      if (reuse) {
        child.stdin.write(input)
      } else {
        child.stdin.end(input)
      }
    })
  }
  return { score, close: () => workers.forEach(stop) }
}

// 只接受部署方指定的本机程序，不继承数据库连接、代理或其他运行凭据。
export function localRetrieval(raw: string) {
  const config = settings.parse(JSON.parse(raw))
  const model = config.reranker
  const disk =
    config.tantivy && config.indexDirectory
      ? openDiskIndex(config.tantivy, config.indexDirectory, config.timeoutMs)
      : undefined
  const space = config.vectors ? openVectorSpace(config.vectors) : undefined
  const search =
    config.tantivy && !disk
      ? adapter(
          config.tantivy,
          [config.resident ? '--serve' : '--search'],
          config.timeoutMs,
          config.resident,
        )
      : undefined
  const vectors = config.dense
  const dense = vectors
    ? adapter(
        vectors.python,
        ['-I', vectors.script, '--dense', vectors.models],
        config.timeoutMs,
        true,
      )
    : undefined
  const rerank = model
    ? adapter(model.python, ['-I', model.script, '--rerank', model.models], config.timeoutMs, true)
    : undefined
  return {
    search: search?.score,
    disk,
    vectors: space,
    backend: search || disk ? ('tantivy-0.27' as const) : undefined,
    reranker: rerank ? ('bge-v1' as const) : undefined,
    capacity: config.resident ? 512 : 96,
    dense: dense?.score,
    minScore: space?.minScore ?? vectors?.minScore,
    rerank: rerank?.score,
    assembly: config.assembly,
    fusion: config.fusion,
    lexicalWeight: config.lexicalWeight,
    traceDecisions: config.traceDecisions,
    close: () => {
      disk?.close()
      space?.local?.close()
      search?.close()
      dense?.close()
      rerank?.close()
    },
  }
}
