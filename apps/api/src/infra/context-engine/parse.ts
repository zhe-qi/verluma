import { hash } from 'node:crypto'

import { ContextFileFormatSchema, type ContextFileFormat } from '@verluma/contract'

import { checkedSource, lineCount, reviewFileStructure } from './chunking.ts'

const maxBytes = 16 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

interface Parsed<Source> {
  body: string
  sourceMap: Source
}

export interface ContextParser<Source = unknown> {
  formats: readonly ContextFileFormat[]
  refresh?: (
    signal: AbortSignal,
    requested?: ContextFileFormat,
  ) => Promise<readonly ContextFileFormat[]>
  parse: (
    format: ContextFileFormat,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) => Promise<Parsed<Source>>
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
    let result: Parsed<unknown>
    if (format !== 'txt' && format !== 'md') {
      await parser?.refresh?.(signal, format)
    }
    if (parser?.formats.includes(format)) {
      result = await parser.parse(format, input, signal)
    } else if (format === 'txt' || format === 'md') {
      const body = decoder.decode(input)
      result = {
        body,
        sourceMap: {
          version: 1,
          parserVersion: 'utf8-v1',
          format,
          reviewRequired: false,
          regions: [{ kind: 'text', firstLine: 1, lastLine: lineCount(body) }],
        },
      }
    } else {
      throw new Error('当前未配置此格式的解析器')
    }
    signal.throwIfAborted()
    const { body, sourceMap } = checkedSource(format, result.body, result.sourceMap)
    // 统一校验所有解析器的原件映射。文本被改写时，即使格式一致也要复核。
    if (
      (format === 'txt' || format === 'md' || format === 'csv') &&
      hash('sha256', body) !== sourceSha256
    ) {
      sourceMap.reviewRequired = true
    }
    return { body, sourceMap: reviewFileStructure(body, sourceMap), sourceSha256 }
  } catch {
    signal.throwIfAborted()
    // 第三方解析器可能在异常里包含原文、文件路径或进程输出。
    throw new Error('文件无法解析，请核对格式、内容及解析器配置')
  }
}
