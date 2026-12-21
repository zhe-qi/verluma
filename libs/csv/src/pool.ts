import { addAbortListener } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'

import { loadAssets } from './assets.ts'
import {
  failure,
  snapshot,
  version,
  type Mode,
  type Request,
  type Response,
  type Result,
  type Session,
} from './protocol.ts'
import { read, write } from './streams.ts'
import { CsvError, type CsvOptions, type CsvPool, type CsvPoolOptions } from './types.ts'

type Assets = Awaited<ReturnType<typeof loadAssets>>
type Job = {
  start(slot: Slot): boolean
  cancel(error: CsvError): void
  done: Promise<void>
}

// emitClose:false 时异步 _destroy 不发 close。只留下不捕获任务的错误处理，
// 等待 closed 后再跨过下一轮 error 派发；不让不响应的源永久占用池名额。
function discardDestroyError() {
  return undefined
}

async function destroySource(source: Readable) {
  source.once('error', discardDestroyError)
  try {
    source.destroy()
    const until = performance.now() + 100
    while (!source.closed && performance.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- 关闭通知可以禁用，等待异步销毁完成
      await delay(5)
    }
    if (source.closed) {
      await delay(0)
      source.off('error', discardDestroyError)
    }
  } catch {
    source.off('error', discardDestroyError)
  }
}

function positive(value: number, max = 0xffffffff) {
  return Number.isInteger(value) && value > 0 && value <= max
}

function fields(values: unknown, columns: number) {
  return (
    Array.isArray(values) &&
    positive(values.length, columns) &&
    values.every((value) => typeof value === 'string')
  )
}

function response(request: Request, result: Response | null, policy: CsvOptions): Result {
  const limit = policy.batch.maxInFlightBytes
  if (
    !result ||
    result.v !== version ||
    result.id !== request.id ||
    result.seq !== request.seq ||
    result.mode !== request.mode
  ) {
    throw new CsvError('PROTOCOL_ERROR')
  }
  if (result.kind === 'error') {
    if (
      (result.line !== undefined && !positive(result.line)) ||
      (result.column !== undefined && !positive(result.column))
    ) {
      throw new CsvError('PROTOCOL_ERROR')
    }
    throw failure(result.reason, result.line, result.column)
  }
  if (request.op !== 'pull') {
    if (result.kind === 'ack') {
      return result
    }
    throw new CsvError('PROTOCOL_ERROR')
  }
  switch (result.kind) {
    case 'need':
    case 'done':
      return result
    case 'event': {
      if (request.mode !== 'read' || !positive(result.length, limit)) {
        break
      }
      const { maxColumns } = policy.limits
      const event = result.event as typeof result.event | null
      if (!event) {
        break
      }
      if (event.kind === 'header' && result.ordinal === 0 && fields(event.fields, maxColumns)) {
        return result
      }
      if (
        event.kind === 'rows' &&
        positive(result.ordinal) &&
        Array.isArray(event.rows) &&
        positive(event.rows.length, request.rows) &&
        event.rows.every(
          (row, index) =>
            row?.ordinal === result.ordinal + index &&
            positive(row.line) &&
            fields(row.fields, maxColumns),
        )
      ) {
        return result
      }
      break
    }
    case 'bytes':
      if (
        request.mode === 'write' &&
        (result.ordinal === 0 || positive(result.ordinal)) &&
        result.bytes instanceof Uint8Array &&
        positive(result.bytes.byteLength, limit) &&
        result.bytes.byteLength === result.bytes.buffer.byteLength
      ) {
        return result
      }
      break
  }
  throw new CsvError('PROTOCOL_ERROR')
}

// 一个名额至多对应一个活线程。销毁期间保留退出承诺，后继任务必须先等到退出。
class Slot {
  job?: Job
  #worker?: Worker
  #pending?: PromiseWithResolvers<unknown>
  #retired?: Promise<number>
  #failures = 0
  #restartAt = 0

  get ready() {
    return this.#worker !== undefined
  }

  async open({ workerPath, module }: Assets, signal: AbortSignal) {
    if (this.#worker) {
      return
    }
    await this.#retired
    signal.throwIfAborted()
    const wait = this.#restartAt - performance.now()
    if (wait > 0) {
      await delay(Math.ceil(wait), undefined, { signal })
    }
    signal.throwIfAborted()
    let worker: Worker
    try {
      worker = new Worker(workerPath, {
        name: 'verluma-csv',
        workerData: { module },
        env: {},
        execArgv: [],
        stdout: true,
        stderr: true,
      })
    } catch {
      this.#backoff()
      throw new CsvError('PROCESS_CRASHED')
    }
    this.#worker = worker
    worker.stdout.resume()
    worker.stderr.resume()
    const fault = (error: CsvError) => {
      if (this.#worker === worker) {
        void this.retire(error)
        this.job?.cancel(error)
      }
    }
    const hello = Promise.withResolvers<unknown>()
    this.#pending = hello
    worker.on('message', (message: unknown) => {
      if (this.#worker !== worker) {
        return
      }
      if (!this.#pending) {
        fault(new CsvError('PROTOCOL_ERROR'))
        return
      }
      this.#pending.resolve(message)
      this.#pending = undefined
    })
    worker.on('messageerror', () => fault(new CsvError('PROTOCOL_ERROR')))
    worker.on('exit', () => fault(new CsvError('PROCESS_CRASHED')))
    worker.on('error', () => fault(new CsvError('PROCESS_CRASHED')))
    const timer = setTimeout(() => fault(new CsvError('PROTOCOL_ERROR')), 5000)
    try {
      const message = (await hello.promise) as { v: number; kind: string } | null
      if (message?.v !== version || message.kind !== 'ready') {
        throw new CsvError('PROTOCOL_ERROR')
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async send(request: Request, policy: CsvOptions): Promise<Result> {
    if (!this.#worker || this.#pending) {
      throw new CsvError('PROTOCOL_ERROR')
    }
    const pending = Promise.withResolvers<unknown>()
    this.#pending = pending
    try {
      this.#worker.postMessage(request, 'bytes' in request ? [request.bytes.buffer] : [])
    } catch {
      this.#pending = undefined
      throw new CsvError('PROTOCOL_ERROR')
    }
    return response(request, (await pending.promise) as Response | null, policy)
  }

  #backoff() {
    this.#failures = Math.min(this.#failures + 1, 8)
    this.#restartAt = performance.now() + 10 * 2 ** this.#failures * (1 + Math.random())
  }

  complete() {
    this.#failures = 0
  }

  retire(error?: CsvError) {
    if (this.#worker) {
      if (error?.code === 'PROCESS_CRASHED' || error?.code === 'PROTOCOL_ERROR') {
        this.#backoff()
      }
      const worker = this.#worker
      this.#worker = undefined
      this.#pending?.reject(error)
      this.#pending = undefined
      this.#retired = worker.terminate()
    }
    return this.#retired ?? Promise.resolve(0)
  }
}

function poolOptions(options?: CsvPoolOptions | null) {
  if (!options) {
    throw new CsvError('INVALID_CONFIG')
  }
  const { size, maxQueue, queueTimeoutMs, shutdownTimeoutMs } = options
  if (
    !positive(size) ||
    (maxQueue !== 0 && !positive(maxQueue)) ||
    !positive(queueTimeoutMs, 0x7fffffff) ||
    (shutdownTimeoutMs !== 0 && !positive(shutdownTimeoutMs, 0x7fffffff))
  ) {
    throw new CsvError('INVALID_CONFIG')
  }
  return { size, maxQueue, queueTimeoutMs, shutdownTimeoutMs }
}

export async function createCsvPool(options: CsvPoolOptions): Promise<CsvPool> {
  const { size, maxQueue, queueTimeoutMs, shutdownTimeoutMs } = poolOptions(options)
  const assets = await loadAssets(options)
  const first = new Slot()
  try {
    await first.open(assets, new AbortController().signal)
  } catch (error) {
    await first.retire()
    throw error instanceof CsvError ? error : new CsvError('PROTOCOL_ERROR')
  }

  const slots = [first]
  const waiting = new Set<Job>()
  let closing: Promise<void> | undefined
  let serial = 0
  // 取消后立即归还排队额度，只计数尚未结束的清理，避免保留已经出队的任务。
  let cleaning = 0
  let drained: PromiseWithResolvers<void> | undefined

  function release(slot: Slot) {
    slot.job = undefined
    if (closing) {
      return
    }
    for (const next of waiting) {
      waiting.delete(next)
      if (next.start(slot)) {
        break
      }
    }
  }

  function run<T>(
    mode: Mode,
    input: CsvOptions,
    source: AsyncIterable<unknown>,
    create: (session: Session, policy: CsvOptions) => AsyncGenerator<T>,
  ): AsyncIterableIterator<T> {
    const controller = new AbortController()
    const { signal } = controller
    const assigned = Promise.withResolvers<Slot | undefined>()
    const done = Promise.withResolvers<void>()
    let slot: Slot | undefined
    let stream: AsyncGenerator<T> | undefined
    let timer: NodeJS.Timeout | undefined
    let subscription: Disposable | undefined
    let queueUntil = 0
    let expired = Infinity
    let pending = false
    let ended = false
    let error: CsvError | undefined

    let readable: Readable | undefined
    function sourceError() {
      finish(new CsvError('SOURCE_ERROR'))
    }
    function detach() {
      readable?.off('error', sourceError)
      readable?.off('close', detach)
      readable = undefined
    }

    function finish(reason?: CsvError) {
      if (ended) {
        return
      }
      ended = true
      error = reason
      clearTimeout(timer)
      subscription?.[Symbol.dispose]()
      waiting.delete(job)
      const sourceToClose = readable
      detach()
      const cleanup = reason && sourceToClose ? destroySource(sourceToClose) : undefined
      if (!slot) {
        assigned.resolve(undefined)
        if (cleanup) {
          cleaning++
          function settled() {
            done.resolve()
            if (--cleaning === 0) {
              drained?.resolve()
            }
          }
          void cleanup.then(settled, settled)
        } else {
          done.resolve()
        }
        return
      }
      const owner = slot
      if (!reason) {
        owner.complete()
        release(owner)
        done.resolve()
        return
      }
      // 即使调用方停在上一次 yield，也主动取消阻塞的源，再收回实例和名额。
      controller.abort(reason)
      void Promise.allSettled([owner.retire(reason), stream?.return(undefined), cleanup]).then(
        () => {
          release(owner)
          done.resolve()
        },
      )
    }

    const job: Job = {
      done: done.promise,
      cancel: finish,
      start(owner) {
        if (performance.now() >= queueUntil) {
          finish(new CsvError('QUEUE_TIMEOUT'))
          return false
        }
        owner.job = job
        slot = owner
        clearTimeout(timer)
        timer = setTimeout(
          () => finish(new CsvError('TIMEOUT')),
          Math.ceil(expired - performance.now()),
        )
        assigned.resolve(owner)
        return true
      },
    }

    function check() {
      signal.throwIfAborted()
      if (performance.now() >= expired) {
        throw new CsvError('TIMEOUT')
      }
    }

    async function begin() {
      if (closing) {
        throw new CsvError('POOL_CLOSED')
      }
      const policy = snapshot(input)
      if (policy.signal.aborted) {
        throw new CsvError('CANCELLED')
      }
      // 在首次拉取时保护尚未启动迭代的 Readable，包括排队和表头暂停期间。
      if (source instanceof Readable) {
        readable = source
        readable.on('error', sourceError)
        readable.once('close', detach)
        if (readable.errored) {
          throw new CsvError('SOURCE_ERROR')
        }
      }
      const now = performance.now()
      expired = now + policy.timeoutMs
      queueUntil = Math.min(expired, now + queueTimeoutMs)
      subscription = addAbortListener(policy.signal, () => finish(new CsvError('CANCELLED')))
      let available =
        slots.find((candidate) => !candidate.job && candidate.ready) ??
        slots.find((candidate) => !candidate.job)
      if (!available && slots.length < size) {
        available = new Slot()
        slots.push(available)
      }
      if (available) {
        job.start(available)
      } else if (waiting.size < maxQueue) {
        waiting.add(job)
        timer = setTimeout(() => finish(new CsvError('QUEUE_TIMEOUT')), Math.ceil(queueUntil - now))
      } else {
        throw new CsvError('QUEUE_FULL')
      }
      const owner = await assigned.promise
      if (!owner) {
        throw error
      }
      await owner.open(assets, signal)
      check()
      const id = ++serial
      let seq = 0
      stream = create(
        {
          signal,
          fail: finish,
          async send(command) {
            try {
              check()
              return await owner.send({ v: version, id, mode, seq: ++seq, ...command }, policy)
            } catch (cause) {
              // 先固定错误并中断 I/O，避免源清理挂起后把格式错误误判为超时。
              finish(cause instanceof CsvError ? cause : new CsvError('PROTOCOL_ERROR'))
              throw error
            }
          },
        },
        policy,
      )
      return stream
    }

    return {
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        if (pending) {
          throw new CsvError('PROTOCOL_ERROR')
        }
        pending = true
        try {
          if (ended) {
            await done.promise
            if (error) {
              throw error
            }
            return { done: true, value: undefined }
          }
          const iterator = stream ?? (await begin())
          check()
          const result = await iterator.next()
          check()
          if (result.done) {
            finish()
          }
          return result
        } catch (cause) {
          finish(cause instanceof CsvError ? cause : new CsvError('SOURCE_ERROR'))
          await done.promise
          const failure = error
          error = undefined
          throw failure
        } finally {
          pending = false
        }
      },
      async return() {
        finish(new CsvError('CANCELLED'))
        await done.promise
        if (!pending) {
          error = undefined
        }
        return { done: true, value: undefined }
      },
    }
  }

  async function shutdown() {
    for (const job of waiting) {
      job.cancel(new CsvError('CANCELLED'))
    }
    const active = slots.flatMap((slot) => (slot.job ? [slot.job] : []))
    const timer = setTimeout(() => {
      for (const job of active) {
        job.cancel(new CsvError('CANCELLED'))
      }
    }, shutdownTimeoutMs)
    const pending = active.map((job) => job.done)
    if (cleaning > 0) {
      drained = Promise.withResolvers<void>()
      pending.push(drained.promise)
    }
    await Promise.all(pending)
    clearTimeout(timer)
    await Promise.all(slots.map((slot) => slot.retire()))
  }

  return {
    readCsv: (source, policy) =>
      run('read', policy, source, (session, fixed) => read(session, source, fixed)),
    writeCsv: (headers, rows, policy) =>
      run('write', policy, rows, (session, fixed) => write(session, headers, rows, fixed)),
    close() {
      // 先发布关闭承诺，源的同步销毁回调重入时也不能再提交任务。
      closing ??= Promise.resolve().then(shutdown)
      return closing
    },
  }
}
