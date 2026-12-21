import { addAbortListener } from 'node:events'

import { render, TypstError, type TypstFiles } from './process.ts'

export { TypstError } from './process.ts'

export type TypstInput = {
  /** 只允许已审核的项目模板。业务数据一律放在 data 中。 */
  template: string
  data: unknown
  /** 可信代码生成的图片，键为 assets/ 下的单个文件名。 */
  assets?: Readonly<Record<string, string | Uint8Array>>
  signal?: AbortSignal
}

const defaults = {
  maxProcesses: 1,
  maxQueue: 4,
  queueTimeoutMs: 2000,
  timeoutMs: 10000,
  maxInputBytes: 1 << 20,
  maxOutputBytes: 10 << 20,
}

export type TypstOptions = Partial<typeof defaults>
export type TypstCompiler = {
  compile: (input: TypstInput) => Promise<Buffer>
  close: () => Promise<void>
}

function snapshot({ template, data, assets }: TypstInput, maxInputBytes: number): TypstFiles {
  let json: string | undefined
  try {
    json = JSON.stringify(data)
  } catch {
    throw new TypstError('COMPILE_FAILED')
  }
  // 首期模板自包含，阻止引入远程包或把数据重新解释为源码。
  if (!json || !template.trim() || /\b(?:import|include|eval)\b/.test(template)) {
    throw new TypstError('COMPILE_FAILED')
  }
  const images = Object.entries(assets ?? {})
  if (
    Buffer.byteLength(json) > maxInputBytes ||
    Buffer.byteLength(template) > 256 << 10 ||
    images.length > 16
  ) {
    throw new TypstError('LIMIT_EXCEEDED')
  }
  const files: TypstFiles = [
    ['main.typ', template],
    ['data.json', json],
  ]
  let bytes = 0
  for (const [name, image] of images) {
    if (!/^[\w-]{1,64}\.(?:svg|png|jpe?g)$/.test(name)) {
      throw new TypstError('COMPILE_FAILED')
    }
    bytes += Buffer.byteLength(image)
    if (bytes > 2 << 20) {
      throw new TypstError('LIMIT_EXCEEDED')
    }
    files.push(['assets/' + name, typeof image === 'string' ? image : Buffer.from(image)])
  }
  return files
}

/** 同一 API 实例的所有文档共用一个编译器。关闭时等待正在执行的进程退出和清理。 */
export function createTypstCompiler(options: TypstOptions = {}): TypstCompiler {
  const limits = { ...defaults, ...options }
  for (const [key, value] of Object.entries(limits)) {
    if (
      !Number.isSafeInteger(value) ||
      value < (key === 'maxQueue' ? 0 : 1) ||
      value > 0x7fffffff
    ) {
      throw new TypstError('LIMIT_EXCEEDED')
    }
  }
  const shutdown = new AbortController()
  const pending = new Set<Promise<Buffer>>()
  const queue = new Set<() => void>()
  let active = 0

  async function reserve(signal: AbortSignal) {
    if (active < limits.maxProcesses) {
      active++
      return
    }
    const job = Promise.withResolvers<void>()
    queue.add(job.resolve)
    const cancel = () => {
      if (queue.delete(job.resolve)) {
        job.reject(new TypstError('BUSY'))
      }
    }
    const abort = addAbortListener(signal, cancel)
    const timer = setTimeout(cancel, limits.queueTimeoutMs)
    try {
      await job.promise
    } finally {
      clearTimeout(timer)
      abort[Symbol.dispose]()
    }
  }

  async function run(files: TypstFiles, signal: AbortSignal) {
    await reserve(signal)
    try {
      signal.throwIfAborted()
      const deadline = AbortSignal.timeout(limits.timeoutMs)
      const execution = AbortSignal.any([signal, deadline])
      try {
        const pdf = await render(files, execution, limits.maxOutputBytes)
        execution.throwIfAborted()
        return pdf
      } catch (error) {
        throw deadline.aborted ? new TypstError('TIMEOUT') : error
      }
    } finally {
      // 直接交接槽位，后到的请求不能抢在队首之前启动。
      const next = queue.values().next().value
      if (next) {
        queue.delete(next)
        next()
      } else {
        active--
      }
    }
  }

  return {
    async compile(input) {
      const signal = input.signal
        ? AbortSignal.any([shutdown.signal, input.signal])
        : shutdown.signal
      try {
        signal.throwIfAborted()
        if (active >= limits.maxProcesses && queue.size >= limits.maxQueue) {
          throw new TypstError('BUSY')
        }
        const task = run(snapshot(input, limits.maxInputBytes), signal)
        pending.add(task)
        try {
          return await task
        } finally {
          pending.delete(task)
        }
      } catch (error) {
        if (signal.aborted) {
          throw new TypstError(shutdown.signal.aborted ? 'CLOSED' : 'ABORTED')
        }
        throw error instanceof TypstError ? error : new TypstError('UNAVAILABLE')
      }
    },
    async close() {
      shutdown.abort()
      await Promise.allSettled(pending)
    },
  }
}
