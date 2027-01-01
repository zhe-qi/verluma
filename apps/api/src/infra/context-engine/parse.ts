import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'

import { parse } from 'csv-parse'
import { z } from 'zod'

import {
  ContextFileFormatSchema,
  type ContextFileFormat,
  type ContextSourceMap,
} from '@verluma/contract'

import { checkedSource, lineCount, reviewFileStructure } from './chunking.ts'

const maxBytes = 16 * 1024 * 1024
const maxOutput = 32 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

interface Parsed {
  body: string
  sourceMap: ContextSourceMap
}

export interface ContextParser {
  formats: readonly ContextFileFormat[]
  parse: (format: ContextFileFormat, bytes: Uint8Array, signal: AbortSignal) => Promise<Parsed>
}

async function parseCsv(bytes: Buffer, signal: AbortSignal): Promise<ContextSourceMap> {
  const regions: ContextSourceMap['regions'] = []
  let start = 0
  let line = 1
  // 分批让出事件循环，逐字段限制列数，避免分隔符密集的输入先构造超大数组。
  async function* chunks() {
    for (let i = 0; i < bytes.length; i += 65_536) {
      signal.throwIfAborted()
      yield setImmediate(bytes.subarray(i, i + 65_536), { signal })
    }
  }
  let cells = 0
  const parser = parse({
    bom: true,
    record_delimiter: ['\r\n', '\n'],
    max_record_size: 1024 * 1024,
    relax_column_count: true,
    cast(value, field) {
      cells++
      if (field.index >= 16_384 || cells > 500_000) {
        throw new Error('表格规模超限')
      }
      return value
    },
    on_record(record: string[], info) {
      if (regions.length >= 65_536 || info.bytes <= start || info.bytes > bytes.length) {
        throw new Error('表格行号无效')
      }
      // 引号内的换行属于同一条记录。按已消费的 UTF-8 字节计 LF，与数据库原文定位一致。
      const firstLine = line
      for (; start < info.bytes; start++) {
        if (bytes[start] === 10) {
          line++
        }
      }
      const first = record.find((cell) => cell.trim())?.trim() ?? ''
      const footnote =
        /^(?:注[：:0-9]|(?:备注|附注)(?:\s|[:：]|$)|单位[：:]|[*†‡]|notes?:|units?:)/iu.test(first)
      regions.push({
        kind: 'cells',
        role: footnote ? 'footnote' : 'table',
        ...(footnote && { reviewRequired: true }),
        sheet: 'CSV',
        startRow: info.records,
        endRow: info.records,
        startColumn: 1,
        endColumn: record.length,
        firstLine,
        lastLine: line - (bytes[start - 1] === 10 ? 1 : 0),
      })
      return null
    },
  })
  await pipeline(chunks(), parser, { signal })
  if (start !== bytes.length) {
    throw new Error('表格记录不完整')
  }
  return { version: 1, parserVersion: 'csv-v1', format: 'csv', reviewRequired: false, regions }
}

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

export async function parseContextFile(
  format: ContextFileFormat,
  bytes: Uint8Array,
  signal: AbortSignal,
  parser?: ContextParser,
) {
  signal.throwIfAborted()
  if (
    !bytes.byteLength ||
    bytes.byteLength > maxBytes ||
    !ContextFileFormatSchema.safeParse(format).success
  ) {
    throw new Error('文件格式或大小无效')
  }
  const input = Buffer.from(bytes)
  const sourceSha256 = hash('sha256', input)
  try {
    let result: Parsed
    if (parser?.formats.includes(format)) {
      result = await parser.parse(format, input, signal)
      // 自定义文本解析若重写了原件，不允许把改写或生成内容直接当作原文。
      if (
        (format === 'txt' || format === 'md' || format === 'csv') &&
        hash('sha256', result.body) !== sourceSha256
      ) {
        result = { body: result.body, sourceMap: { ...result.sourceMap, reviewRequired: true } }
      }
    } else if (format === 'txt' || format === 'md' || format === 'csv') {
      const text = decoder.decode(input)
      // 旧式 CSV 的单独 CR 转为 LF，原件与摘要仍保留上传字节。
      const body = format === 'csv' ? text.replace(/\r(?!\n)/g, '\n') : text
      const sourceMap: ContextSourceMap =
        format === 'csv'
          ? await parseCsv(body === text ? input : Buffer.from(body), signal)
          : {
              version: 1,
              parserVersion: 'utf8-v1',
              format,
              reviewRequired: false,
              regions: [{ kind: 'text', firstLine: 1, lastLine: lineCount(body) }],
            }
      result = { body, sourceMap }
    } else {
      throw new Error('当前未配置此格式的解析器')
    }
    signal.throwIfAborted()
    const { body, sourceMap } = checkedSource(format, result.body, result.sourceMap)
    return { body, sourceMap: reviewFileStructure(body, sourceMap), sourceSha256 }
  } catch {
    signal.throwIfAborted()
    // 第三方解析器可能在异常里包含原文、文件路径或进程输出。
    throw new Error('文件无法解析，请核对格式、内容及解析器配置')
  }
}
