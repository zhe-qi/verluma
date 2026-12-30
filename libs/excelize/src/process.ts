import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, opendir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse } from 'node:path'

import {
  check,
  control,
  ExcelizeError,
  type ExcelizeLimits,
  frames,
  type Operation,
  type Options,
  protocolVersion,
  tag,
  within,
} from './protocol.ts'

const cancelled = () => new ExcelizeError('CANCELLED')

function abortReason(signal: AbortSignal) {
  return signal.reason instanceof ExcelizeError ? signal.reason : cancelled()
}

// 中断时立即解除对下游的等待。不能反复与同一个永不结束的 Promise.race，否则每批都会留下回调。
export async function interruptible<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  const pending = Promise.withResolvers<T>()
  const listener = addAbortListener(signal, () => pending.reject(abortReason(signal)))
  task.then(pending.resolve, pending.reject)
  try {
    return await pending.promise
  } finally {
    listener[Symbol.dispose]()
  }
}

type Waiter = { start: () => void; capacity: number }
const queue = new Set<Waiter>()
let active = 0

function dispatch() {
  for (const request of queue) {
    if (active >= request.capacity) {
      break
    }
    queue.delete(request)
    active++
    request.start()
  }
}

function release() {
  active--
  dispatch()
}

async function reserve({ signal, limits }: Options) {
  if (signal.aborted) {
    throw cancelled()
  }
  if (active < limits.maxProcesses && queue.size === 0) {
    active++
    return
  }
  if (queue.size >= limits.maxQueue) {
    throw new ExcelizeError('QUEUE_FULL')
  }
  const waiting = Promise.withResolvers<void>()
  const request = { start: waiting.resolve, capacity: limits.maxProcesses }
  queue.add(request)
  const fail = (error: ExcelizeError) => {
    if (queue.delete(request)) {
      waiting.reject(error)
      dispatch()
    }
  }
  const timer = setTimeout(
    () => fail(new ExcelizeError('QUEUE_TIMEOUT')),
    Math.min(limits.queueTimeoutMs, limits.timeoutMs),
  )
  const abort = addAbortListener(signal, () => fail(cancelled()))
  try {
    await waiting.promise
  } finally {
    clearTimeout(timer)
    abort[Symbol.dispose]()
  }
}

function absent(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') {
    throw error
  }
  return undefined
}

async function executable() {
  try {
    const override = process.env.EXCELIZE_BIN_PATH
    if (override !== undefined) {
      check(isAbsolute(override) && (await stat(override)).isFile())
      await access(override, constants.X_OK)
      return override
    }
    check(process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
    const file = process.platform === 'win32' ? 'verluma-excelize.exe' : 'verluma-excelize'
    let root = process.cwd()
    // 从当前目录逐级向上核对工作区，找到有效根目录后才允许使用开发构建。
    while (root !== parse(root).root) {
      // oxlint-disable-next-line no-await-in-loop -- 逐级查找最近工作区
      const found = await stat(join(root, 'pnpm-workspace.yaml')).catch(absent)
      if (found?.isFile()) {
        const folder = join(root, 'libs', 'excelize')
        // oxlint-disable-next-line no-await-in-loop -- 必须核对这个工作区中的包名
        const pkg = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'))
        check(pkg.name === '@verluma/excelize')
        const path = join(folder, 'bin', process.platform + '-' + process.arch, file)
        // oxlint-disable-next-line no-await-in-loop -- 只检查命中的程序
        check((await stat(path)).isFile())
        // oxlint-disable-next-line no-await-in-loop -- 在启动前确认可执行权限
        await access(path, constants.X_OK)
        return path
      }
      root = dirname(root)
    }
  } catch {
    throw new ExcelizeError('BINARY_MISSING')
  }
  throw new ExcelizeError('BINARY_MISSING')
}

function gone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

let swept: string | undefined
async function privateDirectory() {
  const uid = process.getuid?.()
  const root = join(tmpdir(), 'verluma-excelize-' + (uid ?? 'user'))
  await mkdir(root, { mode: 0o700, recursive: true })
  const info = await lstat(root)
  if (
    !info.isDirectory() ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
  ) {
    throw new ExcelizeError('IO_ERROR')
  }
  if (swept !== root) {
    const cutoff = performance.timeOrigin - 86400000
    for await (const entry of await opendir(root)) {
      const hit = /^([1-9]\d{0,9})-[\da-zA-Z]{6}$/.exec(entry.name)
      if (!hit || !entry.isDirectory() || !gone(Number(hit[1]))) {
        continue
      }
      const path = join(root, entry.name)
      const child = await lstat(path).catch(absent)
      if (
        child?.isDirectory() &&
        child.mtimeMs < cutoff &&
        (uid === undefined || child.uid === uid)
      ) {
        await rm(path, { recursive: true, force: true })
      }
    }
    swept = root
  }
  return mkdtemp(join(root, process.pid + '-'))
}

function launch(binary: string, dir: string, op: Operation, limits: ExcelizeLimits) {
  const env = {
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    GOMAXPROCS: String(limits.cpu),
    GOMEMLIMIT: String(limits.memoryBytes),
  }
  return spawn(binary, [op, String(protocolVersion)], {
    shell: false,
    windowsHide: true,
    cwd: dir,
    env,
    stdio: 'pipe',
  })
}

export class Session {
  readonly #worker: ChildProcessWithoutNullStreams
  readonly #controller = new AbortController()
  readonly #closed: Promise<number | null>
  readonly #reader: ReturnType<typeof frames>
  readonly #maxFrameBytes: number
  readonly #cleaned: Promise<void>
  readonly signal = this.#controller.signal
  #finishing = false
  #success = false

  constructor(
    worker: ChildProcessWithoutNullStreams,
    options: Options,
    dir: string,
    remaining: number,
  ) {
    this.#worker = worker
    this.#maxFrameBytes = options.limits.maxFrameBytes
    this.#reader = frames(worker.stdout, this.#maxFrameBytes)
    this.#closed = new Promise((resolve) => worker.once('close', resolve))
    worker.on('error', () => this.stop(new ExcelizeError('BINARY_MISSING')))
    // EPIPE 时优先让对应的写回调和标准输出报告错误，不暴露系统路径。
    worker.stdin.on('error', () => {
      worker.stdin.destroy()
    })
    worker.stdout.on('error', () => this.stop(new ExcelizeError('PROCESS_CRASHED')))
    worker.stderr.on('error', () => this.stop(new ExcelizeError('PROCESS_CRASHED')))
    let stderrBytes = 0
    worker.stderr.on('data', (block: Buffer) => {
      stderrBytes += block.length
      if (stderrBytes > 65536) {
        this.stop(new ExcelizeError('PROCESS_CRASHED'))
      }
    })
    const abort = addAbortListener(options.signal, () => this.stop(cancelled()))
    const timeout = setTimeout(() => this.stop(new ExcelizeError('PROCESS_TIMEOUT')), remaining)
    // 调用方停留在 yield 上时也必须在超时或取消后回收进程目录和名额。
    this.#cleaned = this.#closed.then(async (code) => {
      if (!this.#finishing) {
        this.#controller.abort(new ExcelizeError(code === 0 ? 'PROTOCOL_ERROR' : 'PROCESS_CRASHED'))
      }
      clearTimeout(timeout)
      abort[Symbol.dispose]()
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        this.#controller.abort(new ExcelizeError('IO_ERROR'))
      } finally {
        release()
      }
    })
  }

  stop(reason: ExcelizeError) {
    if (this.signal.aborted) {
      return
    }
    this.#controller.abort(reason)
    const child = this.#worker
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 250)
      timer.unref()
      child.once('close', () => clearTimeout(timer))
    }
  }

  async close() {
    if (!this.#success) {
      this.stop(cancelled())
    }
    await this.#cleaned
  }

  async send(type: number, body: Uint8Array = Buffer.alloc(0)) {
    this.signal.throwIfAborted()
    within(1 + body.length <= this.#maxFrameBytes)
    const frame = Buffer.allocUnsafe(5 + body.length)
    frame.writeUInt32LE(1 + body.length)
    frame[4] = type
    frame.set(body, 5)
    // 每次仅写一帧，回调确认管道排空后才允许继续拉取。
    await interruptible(
      new Promise<void>((resolve, reject) => {
        this.#worker.stdin.write(frame, (error) =>
          error ? reject(new ExcelizeError('PROCESS_CRASHED')) : resolve(),
        )
      }),
      this.signal,
    )
  }

  async receive() {
    this.signal.throwIfAborted()
    try {
      const next = await this.#reader.next()
      this.signal.throwIfAborted()
      if (next.done) {
        const code = await this.#closed
        throw new ExcelizeError(code === 0 ? 'PROTOCOL_ERROR' : 'PROCESS_CRASHED')
      }
      return next.value
    } catch (error) {
      throw this.failure(error)
    }
  }

  failure(error: unknown) {
    if (this.signal.aborted) {
      return abortReason(this.signal)
    }
    return error instanceof ExcelizeError ? error : new ExcelizeError('IO_ERROR')
  }

  async acknowledge(type: number, body?: Uint8Array) {
    await this.send(type, body)
    check((await this.receive()).type === tag.ack)
  }

  async finish(body: Buffer, bytes: number) {
    check(control(body).bytes === bytes)
    this.#finishing = true
    this.#worker.stdin.end()
    check((await this.#reader.next()).done)
    const code = await this.#closed
    await this.#cleaned
    this.signal.throwIfAborted()
    if (code !== 0) {
      throw new ExcelizeError('PROCESS_CRASHED')
    }
    this.#success = true
  }
}

export async function open(op: Operation, options: Options) {
  const started = performance.now()
  await reserve(options)
  let dir: string | undefined
  try {
    const binary = await executable()
    dir = await privateDirectory()
    if (options.signal.aborted) {
      throw cancelled()
    }
    const remaining = options.limits.timeoutMs - (performance.now() - started)
    if (remaining <= 0) {
      throw new ExcelizeError('PROCESS_TIMEOUT')
    }
    return new Session(launch(binary, dir, op, options.limits), options, dir, remaining)
  } catch (error) {
    try {
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    } catch {
      throw new ExcelizeError('IO_ERROR')
    } finally {
      release()
    }
    throw error instanceof ExcelizeError ? error : new ExcelizeError('IO_ERROR')
  }
}
