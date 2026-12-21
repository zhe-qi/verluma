import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { lstat, mkdir, mkdtemp, opendir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveTypstAssets } from './assets.ts'

type ErrorCode =
  | 'UNAVAILABLE'
  | 'COMPILE_FAILED'
  | 'LIMIT_EXCEEDED'
  | 'BUSY'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'CLOSED'

export class TypstError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'TypstError'
    this.code = code
  }
}

export type TypstFiles = [string, string | Buffer][]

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
  const root = join(tmpdir(), 'verluma-typst-' + (uid ?? 'user'))
  await mkdir(root, { mode: 0o700, recursive: true })
  const info = await lstat(root)
  if (
    !info.isDirectory() ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
  ) {
    throw new TypstError('UNAVAILABLE')
  }
  if (swept !== root) {
    // 只回收异常退出的实例留下的私有目录。容器重启后可能重复使用同一 PID。
    for await (const entry of await opendir(root)) {
      const match = /^([1-9]\d{0,9})-[\da-zA-Z]{6}$/.exec(entry.name)
      if (!match || !entry.isDirectory()) {
        continue
      }
      const pid = Number(match[1])
      const path = join(root, entry.name)
      const old = pid === process.pid ? await stat(path, { throwIfNoEntry: false }) : undefined
      if (gone(pid) || (old && old.mtimeMs < performance.timeOrigin)) {
        await rm(path, { recursive: true, force: true, maxRetries: 3 })
      }
    }
    swept = root
  }
  return mkdtemp(join(root, process.pid + '-'))
}

async function compile(dir: string, signal: AbortSignal, maxBytes: number) {
  const { binary, fontDir } = await resolveTypstAssets()
  signal.throwIfAborted()
  // PDF/A-2u 将无法显示的字形视为错误。PDF 直接走限长管道，不产生无上限的输出文件。
  const args = [
    'compile',
    '--root',
    '.',
    '--jobs',
    '1',
    '--ignore-system-fonts',
    '--ignore-embedded-fonts',
    '--font-path',
    fontDir,
    '--package-path',
    '.packages',
    '--package-cache-path',
    '.packages',
    '--diagnostic-format',
    'short',
    '--format',
    'pdf',
    '--pdf-standard',
    'a-2u',
    'main.typ',
    '-',
  ]
  const child = spawn(binary, args, {
    shell: false,
    windowsHide: true,
    cwd: dir,
    env: { TMPDIR: dir, TEMP: dir, TMP: dir, HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks: Buffer[] = []
  let size = 0
  let failure: TypstError | undefined
  let kill: NodeJS.Timeout | undefined
  function stop(code: ErrorCode) {
    if (failure) {
      return
    }
    failure = new TypstError(code)
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      kill = setTimeout(() => child.kill('SIGKILL'), 250)
    }
  }
  child.on('error', () => stop('UNAVAILABLE'))
  child.stdout.on('error', () => stop('UNAVAILABLE'))
  child.stderr.on('error', () => stop('UNAVAILABLE'))
  // 包括字体回退在内的警告也不允许交付。诊断可能含业务原文，首块即停止，不保存原文。
  child.stderr.on('data', () => stop('COMPILE_FAILED'))
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > maxBytes) {
      stop('LIMIT_EXCEEDED')
    } else if (!failure) {
      chunks.push(chunk)
    }
  })
  const abort = addAbortListener(signal, () => stop('ABORTED'))
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
  clearTimeout(kill)
  abort[Symbol.dispose]()
  if (failure) {
    throw failure
  }
  const pdf = Buffer.concat(chunks)
  if (
    code !== 0 ||
    pdf.toString('ascii', 0, 5) !== '%PDF-' ||
    pdf.toString('ascii', pdf.length - 5) !== '%%EOF'
  ) {
    throw new TypstError('COMPILE_FAILED')
  }
  return pdf
}

export async function render(files: TypstFiles, signal: AbortSignal, maxBytes: number) {
  const dir = await privateDirectory()
  try {
    if (files.some(([name]) => name.startsWith('assets/'))) {
      await mkdir(join(dir, 'assets'), { mode: 0o700 })
    }
    for (const [name, content] of files) {
      // oxlint-disable-next-line no-await-in-loop -- 失败时先等当前写入结束，避免与目录回收竞争
      await writeFile(join(dir, name), content, { flag: 'wx', mode: 0o600, signal })
    }
    return await compile(dir, signal, maxBytes)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
