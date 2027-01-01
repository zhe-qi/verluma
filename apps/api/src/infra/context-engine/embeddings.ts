import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isAbsolute } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { z } from 'zod'

const purposes = z.enum(['document', 'query'])
type Purpose = z.infer<typeof purposes>
interface Result {
  vectors: number[][]
  tokens: number
  truncated: number
  elapsedMs: number
  costCny: string
}

export interface EmbeddingProvider {
  readonly model: string
  readonly version: string
  readonly dimensions: number
  readonly normalization: 'l2'
  readonly batchSize: number
  embed: (purpose: Purpose, texts: readonly string[], signal: AbortSignal) => Promise<Result>
  close: () => void
}

const model = 'Xenova/bge-small-zh-v1.5'
// embed.py 根据已核验的两份文件、运行库、分词、查询指令、池化与归一化规则计算。
const version = 'v1-999a17ff4e1105e394725c1acaa562b1c5add78ed6c01d6b10e401a0efdd227d'
const dimensions = 512
const maxBytes = 1_048_576
const maxRows = 64
const path = z.string().refine((s) => isAbsolute(s) && !s.includes('\0'))
const settings = z.strictObject({
  python: path,
  script: path,
  models: path,
  batchSize: z.int().min(1).max(maxRows).default(16),
  timeoutMs: z.int().min(1).max(120_000).default(30_000),
  threads: z.int().min(1).max(4).default(1),
})

const envelope = z.strictObject({
  version: z.literal(1),
  model: z.literal(model),
  modelVersion: z.literal(version),
  requestId: z.string(),
  rows: z.unknown(),
})
const row = z.strictObject({
  index: z.int(),
  tokens: z.int().min(2).max(512),
  truncated: z.boolean(),
  vector: z.custom<number[]>((value) => {
    if (!Array.isArray(value) || value.length !== dimensions) {
      return false
    }
    let squared = 0
    for (const x of value) {
      if (!Number.isFinite(x)) {
        return false
      }
      squared += x * x
    }
    return Math.abs(squared - 1) <= 0.0001
  }),
})

type Worker = ChildProcessByStdio<Writable, Readable, null>
interface Job {
  purpose: Purpose
  texts: string[]
  bytes: number[]
  signal: AbortSignal
  start: number
  result: Result
  finish: (failure?: string) => void
}

interface Page {
  job: Job
  requestId: string
  count: number
  parts: Buffer[]
  length: number
}

function decode(page: Page) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(page.parts))
  const { requestId, rows } = envelope.parse(JSON.parse(text))
  if (requestId !== page.requestId || !Array.isArray(rows) || rows.length !== page.count) {
    throw new Error('本机嵌入响应不匹配')
  }
  const { result, purpose } = page.job
  for (const [index, raw] of rows.entries()) {
    const item = row.parse(raw)
    if (
      item.index !== index ||
      (item.truncated && item.tokens !== 512) ||
      (purpose === 'query' && item.tokens < 21)
    ) {
      throw new Error('本机嵌入顺序或用量无效')
    }
    result.vectors.push(item.vector)
    result.tokens += item.tokens
    result.truncated += Number(item.truncated)
  }
}

/** 每个实例只驻留一个进程。文档构建和查询共用有界队列，按页轮转，不跨请求拼批。 */
export function localEmbeddings(config: {
  python: string
  script: string
  models: string
  batchSize?: number
  timeoutMs?: number
  threads?: number
}): EmbeddingProvider {
  const parsed = settings.safeParse(config)
  if (!parsed.success) {
    throw new Error('本机嵌入配置无效，程序和模型目录须使用绝对路径')
  }
  const { python, script, models, batchSize, timeoutMs, threads } = parsed.data
  const jobs = new Set<Job>()
  let reservedBytes = 0
  let worker: Worker | undefined
  let page: Page | undefined
  let idle: NodeJS.Timeout | undefined
  let stopping = false
  let closed = false

  function stop(reason: string) {
    clearTimeout(idle)
    const active = page
    page = undefined
    if (worker && !stopping) {
      // 等待 close 回收进程后才允许启动下一批，避免取消风暴并发加载权重。
      stopping = true
      worker.kill('SIGKILL')
    }
    active?.job.finish(reason)
  }

  function read(chunk: Buffer) {
    if (!page) {
      stop('本机嵌入收到意外响应')
      return
    }
    page.length += chunk.length
    if (page.length > 1024 + page.count * 16_384) {
      stop('本机嵌入响应超限')
      return
    }
    page.parts.push(chunk)
    const end = chunk.indexOf(10)
    if (end === -1) {
      return
    }
    try {
      if (end !== chunk.length - 1) {
        throw new Error('本机嵌入响应多余')
      }
      decode(page)
    } catch {
      // 解析异常、进程输出和取消原因都可能包含原文。
      stop('本机嵌入响应无效')
      return
    }
    const { job } = page
    page = undefined
    if (job.signal.aborted || performance.now() - job.start >= timeoutMs) {
      job.finish(job.signal.aborted ? '本机嵌入已取消' : '本机嵌入超时')
    } else if (job.result.vectors.length === job.texts.length) {
      job.finish()
    } else {
      jobs.delete(job)
      jobs.add(job)
    }
    next()
  }

  function startWorker() {
    const child = spawn(python, ['-I', '-B', script, models, String(threads)], {
      env: { ORT_DISABLE_TELEMETRY: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const failed = () => {
      if (child === worker) {
        stop('本机嵌入进程不可用')
      }
    }
    child.on('error', failed)
    child.stdin.on('error', failed)
    child.stdout.on('error', failed)
    child.stdout.on('data', (chunk: Buffer) => {
      if (child === worker) {
        read(chunk)
      }
    })
    child.once('close', () => {
      worker = undefined
      stopping = false
      stop('本机嵌入进程不可用')
      next()
    })
    return child
  }

  function next() {
    if (closed || stopping || page) {
      return
    }
    clearTimeout(idle)
    const job = jobs.values().next().value
    if (!job) {
      if (worker) {
        idle = setTimeout(() => stop('本机嵌入空闲释放'), 60_000).unref()
      }
      return
    }
    if (job.signal.aborted || performance.now() - job.start >= timeoutMs) {
      job.finish(job.signal.aborted ? '本机嵌入已取消' : '本机嵌入超时')
      next()
      return
    }
    const offset = job.result.vectors.length
    let length = 0
    let count = 0
    for (; count < batchSize && offset + count < job.texts.length; count++) {
      length += job.bytes[offset + count]!
      if (length > maxBytes) {
        break
      }
    }
    try {
      const requestId = randomUUID()
      page = { job, requestId, count, parts: [], length: 0 }
      const input = {
        version: 1,
        requestId,
        modelVersion: version,
        purpose: job.purpose,
        texts: job.texts.slice(offset, offset + count),
      }
      worker ??= startWorker()
      // 每次只写一个有界帧，完整接收对应响应后才继续写入。
      worker.stdin.write(JSON.stringify(input) + '\n')
    } catch {
      stop('本机嵌入进程不可用')
      job.finish('本机嵌入进程不可用')
      next()
    }
  }

  const provider: EmbeddingProvider = {
    model,
    version,
    dimensions,
    normalization: 'l2',
    batchSize,
    async embed(purpose, input, signal) {
      const start = performance.now()
      if (closed) {
        throw new Error('本机嵌入已关闭')
      }
      if (signal.aborted) {
        throw new Error('本机嵌入已取消')
      }
      if (
        !purposes.safeParse(purpose).success ||
        !Array.isArray(input) ||
        !input.length ||
        input.length > maxRows
      ) {
        throw new Error('本机嵌入批次无效')
      }
      if (jobs.size >= 16) {
        throw new Error('本机嵌入资源忙')
      }
      const texts = [...input]
      const bytes = texts.map((text) => {
        const size =
          typeof text === 'string' && text.length <= maxBytes ? Buffer.byteLength(text) : Infinity
        if (size > maxBytes || !text.trim() || !text.isWellFormed() || text.includes('\0')) {
          throw new Error('本机嵌入文本无效或超限')
        }
        return size
      })
      const total = bytes.reduce((sum, size) => sum + size, 0)
      if (reservedBytes + total > maxRows * maxBytes) {
        throw new Error('本机嵌入资源忙')
      }
      return new Promise<Result>((resolve, reject) => {
        function cancel(reason: string) {
          if (page?.job === job) {
            stop(reason)
          } else {
            job.finish(reason)
          }
        }
        const job: Job = {
          purpose,
          texts,
          bytes,
          start,
          signal,
          result: { vectors: [], tokens: 0, truncated: 0, costCny: '0', elapsedMs: 0 },
          finish(failure) {
            if (!jobs.delete(job)) {
              return
            }
            reservedBytes -= total
            clearTimeout(timer)
            listener[Symbol.dispose]()
            if (failure) {
              reject(new Error(failure))
            } else {
              job.result.elapsedMs = Math.round(performance.now() - start)
              resolve(job.result)
            }
          },
        }
        const listener = addAbortListener(signal, () => cancel('本机嵌入已取消'))
        const timer = setTimeout(
          () => cancel('本机嵌入超时'),
          Math.max(1, Math.ceil(timeoutMs - (performance.now() - start))),
        )
        jobs.add(job)
        reservedBytes += total
        next()
      })
    },
    close() {
      closed = true
      stop('本机嵌入已关闭')
      for (const job of jobs) {
        job.finish('本机嵌入已关闭')
      }
    },
  }
  return Object.freeze(provider)
}
