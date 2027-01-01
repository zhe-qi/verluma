import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import process from 'node:process'

import { Effect, Exit } from 'effect'
import { z } from 'zod'

const maxKeys = 65_536
const batch = 128
const maxLine = 8 * 1024 * 1024
const maxDocument = 1024 * 1024
const unavailable = 'unavailable' as const
const expired = Symbol('检索超时')

const maxGroups = 1 << 20
const maxBlocks = 1 << 24
const groupFrame = 8192
const maxViews = 4
const keyPattern = /^[0-9a-f]{64}$/u
const queryFields = {
  query: z
    .string()
    .min(1)
    .refine((s) => s.length <= 4096 && s.isWellFormed()),
  limit: z.int().min(1).max(batch),
}
const deadline = z.number().optional()
const requestSchema = z.strictObject({
  ...queryFields,
  deadline,
  keys: z
    .custom<string[]>((v) => Array.isArray(v) && v.length <= maxKeys)
    .pipe(z.array(z.string().regex(keyPattern))),
})
export interface DiskGroup {
  readonly key: string
  readonly count: number
}
const warmSchema = z.strictObject({
  groups: z.custom<readonly DiskGroup[]>(
    (value) => Array.isArray(value) && value.length <= maxGroups,
  ),
  deadline,
})
const groupSchema = warmSchema.extend(queryFields)
const header = { version: z.literal(2), requestId: z.uuid() }
const position = z
  .int()
  .min(0)
  .max(maxKeys - 1)
const hit = z.strictObject({
  position: z
    .int()
    .min(0)
    .max(maxBlocks - 1),
  score: z.number().positive(),
})
const response = z.discriminatedUnion('op', [
  z.strictObject({
    ...header,
    op: z.literal('missing'),
    positions: z.array(position).max(maxKeys),
    removed: z.int().min(0).max(maxKeys),
  }),
  z.strictObject({ ...header, op: z.literal('accepted'), count: z.int().min(1).max(batch) }),
  z.strictObject({ ...header, op: z.literal('hits'), hits: z.array(hit).max(batch) }),
])
const v3 = { version: z.literal(3), requestId: z.uuid() }
const added = z.int().min(0).max(maxBlocks)
const groupResponse = z.discriminatedUnion('op', [
  z.strictObject({ ...v3, op: z.literal('started'), cached: z.boolean() }),
  z.strictObject({
    ...v3,
    op: z.literal('missing'),
    positions: z
      .array(
        z
          .int()
          .min(0)
          .max(maxGroups - 1),
      )
      .max(groupFrame),
  }),
  z.strictObject({ ...v3, op: z.literal('accepted'), count: z.int().min(1).max(groupFrame) }),
  z.strictObject({ ...v3, op: z.literal('hits'), hits: z.array(hit).max(batch), added }),
  z.strictObject({ ...v3, op: z.literal('warmed'), added }),
  z.strictObject({ ...v3, op: z.literal('pruned'), removed: z.int().nonnegative() }),
])

type Request = { query: string; limit: number; deadline?: number } & (
  | { keys: readonly string[]; groups?: never }
  | { groups: readonly DiskGroup[]; keys?: never }
)
type Read<E, R> = (positions: readonly number[]) => Effect.Effect<readonly string[], E, R>
type Result = { hits: z.infer<typeof hit>[]; added: number; removed: number }
type Failure = 'timeout' | 'unavailable' | 'budget'
export interface DiskIndex {
  close: () => void
  recall: <E, R>(request: Request, read: Read<E, R>) => Effect.Effect<Result, E | Failure, R>
  warm: <E, R>(
    request: z.infer<typeof warmSchema>,
    read: Read<E, R>,
  ) => Effect.Effect<Omit<Result, 'hits'>, E | Failure, R>
  prune: (keys: readonly string[]) => Effect.Effect<{ removed: number }, 'timeout' | 'unavailable'>
}
// 目录由部署方独占。只创建最后一级，每轮复核路径，目录或程序替换后不能借用旧进程。
async function identity(file: string, directory: string, signal: AbortSignal) {
  if (
    !process.geteuid ||
    !isAbsolute(file) ||
    !isAbsolute(directory) ||
    resolve(directory) !== directory ||
    resolve(file) !== file ||
    dirname(directory) === directory
  ) {
    throw new Error('索引路径无效')
  }
  const uid = BigInt(process.geteuid())
  const parents = new Set<string>()
  for (const path of [directory, file]) {
    for (let parent = dirname(path); !parents.has(parent); parent = dirname(parent)) {
      parents.add(parent)
    }
  }
  const ancestors = await Promise.all(Array.from(parents, (path) => lstat(path, { bigint: true })))
  for (const info of ancestors) {
    const sticky = info.uid === 0n && !!(info.mode & 0o1000n)
    if (
      !info.isDirectory() ||
      (info.uid !== uid && info.uid !== 0n) ||
      (!sticky && !!(info.mode & 0o022n))
    ) {
      throw new Error('索引父目录不安全')
    }
  }
  const program = await lstat(file, { bigint: true })
  if (
    !program.isFile() ||
    (program.uid !== uid && program.uid !== 0n) ||
    (program.mode & 0o6022n) !== 0n ||
    (program.mode & 0o111n) === 0n
  ) {
    throw new Error('检索程序无效')
  }
  signal.throwIfAborted()
  try {
    await mkdir(directory, { mode: 0o700 })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
  }
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777n) !== 0o700n) {
    throw new Error('索引目录不安全')
  }
  return [info.dev, info.ino, program.dev, program.ino, program.ctimeNs].join('/')
}

// 一次只允许一个未确认的帧，同时等待写入完成与完整换行。没有等待者时的任何输出
// 都使进程失效，避免在批读期间或空闲时积存数据，随后被当作下一次请求的响应。
function start(file: string, directory: string, binding: string, version: 2 | 3) {
  const child = spawn(file, [version === 3 ? '--index-v3' : '--index', directory], {
    env: {},
    cwd: directory,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lifetime = new AbortController()
  const views = new Map<string, string>()
  const state: { committed?: ReadonlySet<string> } = {}
  lifetime.signal.addEventListener(
    'abort',
    () => {
      state.committed = undefined
      views.clear()
    },
    { once: true },
  )
  let pending: ((chunk: Buffer) => void) | undefined
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => {
      lifetime.abort()
      resolve()
    })
  })
  function stop() {
    if (!lifetime.signal.aborted) {
      lifetime.abort()
      child.kill('SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
    }
  }
  child.once('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('data', (chunk: Buffer) => {
    if (pending) {
      pending(chunk)
    } else {
      stop()
    }
  })

  function exchange(line: string, cap: number) {
    return new Promise<string>((resolve, reject) => {
      lifetime.signal.throwIfAborted()
      if (pending) {
        throw new Error('索引进程忙')
      }
      const chunks: Buffer[] = []
      let size = 0
      let flushed = false
      let complete = false
      const failed = () => {
        pending = undefined
        reject(new Error('索引进程退出'))
      }
      lifetime.signal.addEventListener('abort', failed, { once: true })
      function finish() {
        if (!flushed || !complete || lifetime.signal.aborted) {
          return
        }
        pending = undefined
        lifetime.signal.removeEventListener('abort', failed)
        try {
          resolve(
            new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
              Buffer.concat(chunks, size),
            ),
          )
        } catch {
          reject(new Error('索引响应编码无效'))
        }
      }
      pending = (chunk) => {
        size += chunk.length
        const newline = chunk.indexOf(10)
        if (complete || size > cap || (newline >= 0 && newline !== chunk.length - 1)) {
          stop()
          return
        }
        chunks.push(chunk)
        complete = newline >= 0
        finish()
      }
      child.stdin.write(line, (error) => {
        if (error) {
          stop()
        } else {
          flushed = true
          finish()
        }
      })
    })
  }
  // 子进程在批读期间退出也要中断回读，不能等到下一帧才发现。
  const disconnected = Effect.callback<never, 'unavailable'>((resume) => {
    const abort = () => resume(Effect.fail(unavailable))
    if (lifetime.signal.aborted) {
      abort()
      return
    }
    lifetime.signal.addEventListener('abort', abort, { once: true })
    return Effect.sync(() => lifetime.signal.removeEventListener('abort', abort))
  })
  return {
    binding,
    version,
    views,
    signal: lifetime.signal,
    exchange,
    disconnected,
    stop,
    exited,
    state,
  }
}

type Worker = ReturnType<typeof start>

type Frame =
  | { op: 'prepare'; keys: string[] }
  | { op: 'prepare'; groups: number; blocks: number; reuse: string | null }
  | { op: 'groups'; first: number; items: DiskGroup[] }
  | { op: 'add'; positions: number[]; documents: readonly string[] }
  | { op: 'search'; query: string; limit: number }
  | { op: 'warm' | 'commit' }
  | { op: 'prune'; groups: number }
  | { op: 'keys'; first: number; keys: string[] }

function send<S extends typeof response | typeof groupResponse>(
  worker: Worker,
  requestId: string,
  until: number,
  frame: Frame,
  parser: S,
) {
  return Effect.tryPromise<z.infer<S>, 'timeout' | 'unavailable'>({
    try: async () => {
      const line = JSON.stringify({ version: worker.version, requestId, ...frame }) + '\n'
      if (Buffer.byteLength(line) > maxLine) {
        throw new Error('索引输入过长')
      }
      if (performance.now() >= until) {
        throw expired
      }
      const cap =
        frame.op === 'prepare' || frame.op === 'groups'
          ? 512 * 1024
          : frame.op === 'search'
            ? 16 * 1024
            : 256
      const raw = await worker.exchange(line, cap)
      const value = parser.parse(JSON.parse(raw))
      // 返回字符串均不含冒号。核对 JSON 成员总数，拒绝 JSON.parse 会覆盖的重名字段。
      const fields = Object.keys(value).length + (value.op === 'hits' ? 2 * value.hits.length : 0)
      if (value.requestId !== requestId || raw.split(':').length !== fields + 1) {
        throw new Error('索引响应不匹配')
      }
      if (performance.now() >= until) {
        throw expired
      }
      return value as z.infer<S>
    },
    catch: (error) => (error === expired ? 'timeout' : unavailable),
  })
}
// 回读按 128 个位置分批。再按实际转义长度拆成多帧，避免控制字符膨胀后超限。
// 预留 1024 字节给固定头、位置和换行，发送前还要逐帧检查最终字节数。
function pack(rows: readonly string[], expected: number) {
  if (!Array.isArray(rows) || rows.length !== expected) {
    return
  }
  const documents = Array.from<string>(rows)
  const ends: number[] = []
  let bytes = 1024
  for (let i = 0; i < documents.length; i++) {
    const doc: unknown = documents[i]
    if (typeof doc !== 'string' || !doc.isWellFormed() || Buffer.byteLength(doc) > maxDocument) {
      return
    }
    const lf = doc.indexOf('\n')
    if (lf < 0 || lf === doc.length - 1) {
      return
    }
    const n = Buffer.byteLength(JSON.stringify(doc)) + 1
    if (bytes + n > maxLine) {
      ends.push(i)
      bytes = 1024
    }
    bytes += n
  }
  ends.push(expected)
  return { documents, ends }
}

const transfer = Effect.fnUntraced(function* <E, R>(
  worker: Worker,
  requestId: string,
  until: number,
  selected: number[],
  read: Read<E, R>,
) {
  const packed = pack(yield* read(Object.freeze(selected)), selected.length)
  if (!packed) {
    return yield* Effect.fail(unavailable)
  }
  const { documents, ends } = packed
  let from = 0
  for (const end of ends) {
    const accepted = yield* send(
      worker,
      requestId,
      until,
      {
        op: 'add',
        positions: selected.slice(from, end),
        documents: documents.slice(from, end),
      },
      worker.version === 2 ? response : groupResponse,
    )
    if (accepted.op !== 'accepted' || accepted.count !== end - from) {
      return yield* Effect.fail(unavailable)
    }
    from = end
  }
})

const checkHits = Effect.fnUntraced(function* (
  result: { hits: Result['hits'] },
  size: number,
  limit: number,
) {
  if (result.hits.length > limit) {
    return yield* Effect.fail(unavailable)
  }
  const seen = new Set<number>()
  for (const [i, hit] of result.hits.entries()) {
    const prev = result.hits[i - 1]
    if (
      hit.position >= size ||
      seen.has(hit.position) ||
      (prev &&
        (prev.score < hit.score || (prev.score === hit.score && prev.position >= hit.position)))
    ) {
      return yield* Effect.fail(unavailable)
    }
    seen.add(hit.position)
  }

  return result.hits
})

const synchronize = Effect.fnUntraced(function* <E, R>(
  worker: Worker,
  request: z.infer<typeof requestSchema>,
  read: Read<E, R>,
  until: number,
) {
  const requestId = randomUUID()
  const { keys, query, limit } = request
  const ask = (frame: Frame) => send(worker, requestId, until, frame, response)
  const needed = yield* ask({ op: 'prepare', keys })
  if (
    needed.op !== 'missing' ||
    needed.removed + keys.length - needed.positions.length > maxKeys ||
    needed.positions.some((n, i, a) => n >= keys.length || (i > 0 && n <= a[i - 1]!))
  ) {
    return yield* Effect.fail(unavailable)
  }
  const { positions, removed } = needed
  // 首轮只能校验进程报告的范围。复用同一独占写者后，先按上轮确认的键集核对差分，
  // 防止合法位置被错报为缺失而引发多余回读。没有缓存原文或查询。
  const previous = worker.state.committed
  if (previous) {
    let cursor = 0
    for (const [i, key] of keys.entries()) {
      if (!previous.has(key)) {
        if (positions[cursor] !== i) {
          return yield* Effect.fail(unavailable)
        }
        cursor++
      }
    }
    if (cursor !== positions.length || removed !== previous.size + cursor - keys.length) {
      return yield* Effect.fail(unavailable)
    }
  }

  for (let i = 0; i < positions.length; i += batch) {
    yield* transfer(worker, requestId, until, positions.slice(i, i + batch), read)
  }
  const result = yield* ask({ op: 'search', query, limit })
  if (result.op !== 'hits') {
    return yield* Effect.fail(unavailable)
  }
  const hits = yield* checkHits(result, keys.length, limit)
  return { hits, added: positions.length, removed }
})

// 固定宽度键和累计块边界共同决定有序清单。每轮从本次授权结果计算摘要，不接受外部句柄。
// 只保存最近四套摘要及本进程返回的编号，不长期持有百万组的原文或键数组。
const describe = Effect.fnUntraced(function* (groups: readonly DiskGroup[], until: number) {
  const n = groups.length
  const keys = new Set<string>()
  const items: string[] = []
  const offsets = new Uint32Array(n + 1)
  const digest = createHash('sha256')
  for (let first = 0; first < n; first += groupFrame) {
    const end = Math.min(first + groupFrame, n)
    for (let i = first; i < end; i++) {
      const group = groups[i]
      if (
        !group ||
        typeof group.key !== 'string' ||
        !keyPattern.test(group.key) ||
        keys.has(group.key) ||
        !Number.isSafeInteger(group.count) ||
        group.count < 1 ||
        group.count > maxBlocks - offsets[i]! ||
        Object.keys(group).length !== 2
      ) {
        return yield* Effect.fail(unavailable)
      }
      keys.add(group.key)
      items.push(group.key)
      offsets[i + 1] = offsets[i]! + group.count
    }
    digest.update(items.slice(first, end).join(''), 'ascii')
    if (performance.now() >= until) {
      return yield* Effect.fail('timeout' as const)
    }
    if (end < n) {
      yield* Effect.yieldNow
    }
  }
  digest.update(offsets)
  return { keys: items, offsets, blocks: offsets[n]!, digest: digest.digest('hex') }
})
type Manifest = Effect.Success<ReturnType<typeof describe>>

function* expand(positions: readonly number[], offsets: Uint32Array) {
  let selected: number[] = []
  for (const i of positions) {
    for (let p = offsets[i]!; p < offsets[i + 1]!; p++) {
      selected.push(p)
      if (selected.length === batch) {
        yield selected
        selected = []
      }
    }
  }
  if (selected.length) {
    yield selected
  }
}

const synchronizeGroups = Effect.fnUntraced(function* <E, R>(
  worker: Worker,
  plan: Manifest,
  read: Read<E, R>,
  until: number,
  query?: { query: string; limit: number },
) {
  const { keys, offsets, blocks, digest } = plan
  const requestId = randomUUID()
  const ask = (frame: Frame) => send(worker, requestId, until, frame, groupResponse)
  const reuse = worker.views.get(digest) ?? null
  const started = yield* ask({ op: 'prepare', groups: keys.length, blocks, reuse })
  if (started.op !== 'started' || started.cached !== (reuse !== null)) {
    return yield* Effect.fail(unavailable)
  }
  let added = 0
  if (!started.cached) {
    for (let first = 0; first < keys.length; first += groupFrame) {
      const items = keys
        .slice(first, first + groupFrame)
        .map((key, i) => ({ key, count: offsets[first + i + 1]! - offsets[first + i]! }))
      const needed = yield* ask({ op: 'groups', first, items })
      if (
        needed.op !== 'missing' ||
        needed.positions.some(
          (p, i, a) => p < first || p >= first + items.length || (i > 0 && p <= a[i - 1]!),
        )
      ) {
        return yield* Effect.fail(unavailable)
      }
      for (const selected of expand(needed.positions, offsets)) {
        yield* transfer(worker, requestId, until, selected, read)
        added += selected.length
      }
    }
  }
  const result = yield* ask(
    query ? { op: 'search', query: query.query, limit: query.limit } : { op: 'warm' },
  )
  if (
    (result.op !== 'hits' && result.op !== 'warmed') ||
    result.added !== added ||
    (result.op === 'hits') !== !!query
  ) {
    return yield* Effect.fail(unavailable)
  }
  const hits = result.op === 'hits' ? yield* checkHits(result, blocks, query!.limit) : []
  worker.views.delete(digest)
  if (worker.views.size >= maxViews) {
    worker.views.delete(worker.views.keys().next().value!)
  }
  worker.views.set(digest, requestId)
  return { hits, added, removed: 0 }
})

const removeGroups = Effect.fnUntraced(function* (worker: Worker, keys: string[], until: number) {
  const requestId = randomUUID()
  const ask = (frame: Frame) => send(worker, requestId, until, frame, groupResponse)
  const prepared = yield* ask({ op: 'prune', groups: keys.length })
  if (prepared.op !== 'started' || prepared.cached) {
    return yield* Effect.fail(unavailable)
  }
  for (let first = 0; first < keys.length; first += groupFrame) {
    const page = keys.slice(first, first + groupFrame)
    const ack = yield* ask({ op: 'keys', first, keys: page })
    if (ack.op !== 'accepted' || ack.count !== page.length) {
      return yield* Effect.fail(unavailable)
    }
  }
  const result = yield* ask({ op: 'commit' })
  if (result.op !== 'pruned' || result.removed > keys.length * maxBlocks) {
    return yield* Effect.fail(unavailable)
  }
  worker.views.clear()
  return { removed: result.removed }
})

export function openDiskIndex(file: string, directory: string, timeoutMs: number): DiskIndex {
  let closed = false
  let busy = false
  let worker: Worker | undefined
  let idle: NodeJS.Timeout | undefined

  const acquire = Effect.suspend(() => {
    if (closed || busy) {
      return Effect.fail(unavailable)
    }
    clearTimeout(idle)
    busy = true
    return Effect.void
  })

  const connect = Effect.fnUntraced(function* (version: 2 | 3) {
    const binding = yield* Effect.tryPromise({
      try: (signal) => identity(file, directory, signal),
      catch: () => unavailable,
    })
    if (
      worker?.signal.aborted ||
      (worker && (worker.binding !== binding || worker.version !== version))
    ) {
      worker.stop()
      yield* Effect.promise(() => worker!.exited)
      worker = undefined
    }
    if (closed) {
      return yield* Effect.fail(unavailable)
    }
    const child = yield* Effect.try({
      try: () => (worker ??= start(file, directory, binding, version)),
      catch: () => unavailable,
    })

    return child
  })

  const serial = Effect.fnUntraced(function* <A, E, R>(
    deadline: number | undefined,
    work: (until: number) => Effect.Effect<A, E, R>,
  ) {
    const now = performance.now()
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      (deadline !== undefined && !Number.isFinite(deadline))
    ) {
      return yield* Effect.fail(unavailable)
    }
    const until = Math.min(now + timeoutMs, deadline ?? Infinity)
    if (until - now < 1) {
      return yield* Effect.fail('budget' as const)
    }
    return yield* Effect.acquireUseRelease(
      acquire,
      () =>
        work(until).pipe(
          Effect.timeoutOrElse({
            duration: Math.max(1, Math.floor(until - performance.now())),
            orElse: () => Effect.fail('timeout' as const),
          }),
        ),
      (_, exit) =>
        Effect.promise(async () => {
          if (worker) {
            const child = worker
            if (Exit.isFailure(exit) || child.signal.aborted || closed) {
              child.stop()
              await child.exited
              worker = undefined
            } else {
              idle = setTimeout(child.stop, 60_000).unref()
            }
          }
          busy = false
        }),
    )
  })

  function grouped<E, R>(
    request: z.infer<typeof warmSchema>,
    read: Read<E, R>,
    until: number,
    query?: { query: string; limit: number },
  ) {
    return Effect.gen(function* () {
      const plan = yield* describe(request.groups, until)
      const child = yield* connect(3)
      return yield* Effect.raceFirst(
        synchronizeGroups(child, plan, read, until, query),
        child.disconnected,
      )
    })
  }
  const recall = Effect.fn('context-engine.diskRecall')(function* <E, R>(
    request: Request,
    read: Read<E, R>,
  ) {
    return yield* serial(request.deadline, (until) =>
      Effect.gen(function* () {
        if ('groups' in request) {
          const checked = groupSchema.safeParse(request)
          if (!checked.success) {
            return yield* Effect.fail(unavailable)
          }
          return yield* grouped(checked.data, read, until, checked.data)
        }
        const checked = requestSchema.safeParse(request)
        if (!checked.success) {
          return yield* Effect.fail(unavailable)
        }
        const keys = new Set(checked.data.keys)
        if (keys.size !== checked.data.keys.length) {
          return yield* Effect.fail(unavailable)
        }
        const child = yield* connect(2)
        const result = yield* Effect.raceFirst(
          synchronize(child, checked.data, read, until),
          child.disconnected,
        )
        child.state.committed = keys
        return result
      }),
    )
  })
  const warm = Effect.fn('context-engine.diskWarm')(function* <E, R>(
    request: z.infer<typeof warmSchema>,
    read: Read<E, R>,
  ) {
    return yield* serial(request.deadline, (until) =>
      Effect.gen(function* () {
        const checked = warmSchema.safeParse(request)
        if (!checked.success) {
          return yield* Effect.fail(unavailable)
        }
        const { added, removed } = yield* grouped(checked.data, read, until)
        return { added, removed }
      }),
    )
  })
  const prune = Effect.fn('context-engine.diskPrune')(function* (input: readonly string[]) {
    return yield* serial(undefined, (until) =>
      Effect.gen(function* () {
        if (!Array.isArray(input) || input.length > maxGroups) {
          return yield* Effect.fail(unavailable)
        }
        const keys = Array.from<string>(input)
        if (
          keys.some((k) => typeof k !== 'string' || !keyPattern.test(k)) ||
          new Set(keys).size !== keys.length
        ) {
          return yield* Effect.fail(unavailable)
        }
        const child = yield* connect(3)
        return yield* Effect.raceFirst(removeGroups(child, keys, until), child.disconnected)
      }),
    ).pipe(Effect.mapError((error) => (error === 'budget' ? ('timeout' as const) : error)))
  })
  return {
    recall,
    warm,
    prune,
    close() {
      closed = true
      clearTimeout(idle)
      worker?.stop()
    },
  }
}
