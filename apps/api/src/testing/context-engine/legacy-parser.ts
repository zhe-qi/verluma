// 仅供模板源仓与旧 Python 基线对照。生产组件不加载此协议。
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

import { z } from 'zod'

import { checkedSource } from '#infra/context-engine/chunking'
import type { ContextParser } from '#infra/context-engine/parse'
import type { ContextFileFormat } from '@verluma/contract'

const maxOutput = 32 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const path = z.string().refine(isAbsolute, '解析器只允许绝对路径')
const settings = z.strictObject({
  python: path,
  script: path,
  timeoutMs: z.int().min(1).max(120_000).default(60_000),
})
const response = z.strictObject({ body: z.string(), sourceMap: z.record(z.string(), z.unknown()) })
const localFormats = ['pdf', 'xlsx', 'png', 'jpeg', 'docx', 'pptx'] as const
const readiness = z.strictObject({
  version: z.literal(3),
  formats: z
    .array(z.enum(localFormats))
    .length(localFormats.length)
    .refine((formats) => new Set(formats).size === localFormats.length),
})

// 子进程不继承服务密钥、工作区路径参数或用户输入的文件名。只接受有界的协议响应。
function runParser(
  config: z.infer<typeof settings>,
  format: ContextFileFormat | '--check',
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const checking = format === '--check'
  return new Promise<unknown>((resolve, reject) => {
    const child = spawn(config.python, ['-I', '-B', config.script, format], {
      env: { ORT_DISABLE_TELEMETRY: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const output: Buffer[] = []
    let length = 0
    let failure: string | undefined
    function stop(reason: string) {
      failure ??= reason
      child.kill('SIGKILL')
    }
    const abort = () => stop('文件解析已取消')
    const timer = setTimeout(() => stop('文件解析超时'), checking ? 15_000 : config.timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', () => stop('文件解析器不可用'))
    child.stdin.on('error', () => stop('文件读取失败'))
    child.stdout.on('error', () => stop('文件解析失败'))
    child.stdout.on('data', (piece: Buffer) => {
      length += piece.byteLength
      if (length > (checking ? 1024 : maxOutput)) {
        stop('解析结果超限')
      } else {
        output.push(piece)
      }
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (failure || code !== 0) {
        reject(new Error(failure ?? '文件解析失败'))
        return
      }
      try {
        resolve(JSON.parse(decoder.decode(Buffer.concat(output))))
      } catch {
        reject(new Error('文件解析结果无效'))
      }
    })
    child.stdin.end(bytes)
  })
}

export function localParser(
  raw: string,
  signal = new AbortController().signal,
): Promise<ContextParser> {
  return startParser(settings.parse(JSON.parse(raw)), signal)
}

async function startParser(
  config: z.infer<typeof settings>,
  signal: AbortSignal,
): Promise<ContextParser> {
  // 建层时检查一次，用独立的启动时限，不向每次上传或目录请求重复收取模型加载成本。
  try {
    readiness.parse(await runParser(config, '--check', Buffer.alloc(0), signal))
  } catch {
    signal.throwIfAborted()
    throw new Error('文件解析器自检失败')
  }
  signal.throwIfAborted()
  let busy = false
  return {
    formats: localFormats,
    async parse(format, bytes, signal) {
      if (busy) {
        throw new Error('文件解析器忙')
      }
      busy = true
      try {
        const parsed = response.parse(await runParser(config, format, bytes, signal))
        const version = format === 'pdf' || format === 'docx' ? 'v3' : 'v1'
        if (parsed.sourceMap['parserVersion'] !== 'local-' + format + '-' + version) {
          throw new Error('文件解析器版本不一致')
        }
        return checkedSource(format, parsed.body, parsed.sourceMap)
      } finally {
        busy = false
      }
    },
  }
}
