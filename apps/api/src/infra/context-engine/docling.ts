import type { ContextFileFormat, ContextSourceMap } from '@verluma/contract'

import { convertDocument, inspect, media, type Format } from './docling-document.ts'
import { samples } from './docling-samples.ts'
import type { ContextParser } from './parse.ts'

interface Config {
  url: string
  key?: string
  timeoutMs: number
  concurrency: number
  version: string
  formats: readonly string[]
}

function endpoint(config: Config) {
  const url = URL.parse(config.url)
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    typeof config.version !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,68}$/u.test(config.version) ||
    !Number.isSafeInteger(config.timeoutMs) ||
    config.timeoutMs < 1 ||
    config.timeoutMs > 120_000 ||
    !Number.isSafeInteger(config.concurrency) ||
    config.concurrency < 1 ||
    config.concurrency > 32
  ) {
    return undefined
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/v1/convert/file'
  return url
}

const maxResponse = 32 * 1024 * 1024

async function read(response: Response) {
  if (
    response.status !== 200 ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json' ||
    Number(response.headers.get('content-length')) > maxResponse
  ) {
    await response.body?.cancel()
    throw new Error('文档服务响应无效')
  }
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of response.body) {
    size += part.byteLength
    if (size > maxResponse) {
      throw new Error('文档解析结果超限')
    }
    parts.push(part)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size))
}

function verifiedSample(
  format: Format,
  result: ReturnType<typeof convertDocument>,
  native: boolean,
) {
  const {
    body,
    sourceMap: { regions },
  } = result
  switch (format) {
    case 'pdf':
    case 'png':
    case 'jpeg': {
      const area = regions[0]
      if (area?.kind !== 'page' || area.page !== 1 || regions.length !== 1) {
        return false
      }
      const [l, t, r, b] = area.box
      return (
        body.replaceAll(/\s/gu, '') === (native ? 'VERLUMA7429' : '中文测试') &&
        l < 0.4 &&
        t < 0.5 &&
        r > 0.6 &&
        b > 0.5 &&
        l >= 0.05 &&
        t >= 0.1 &&
        r <= 0.95 &&
        b <= 0.9
      )
    }
    case 'docx':
      return (
        body === '文档测试\n编号\t名称\n甲\t示例' &&
        regions[0]?.kind === 'paragraph' &&
        regions[0].paragraph === 2 &&
        regions
          .slice(1)
          .every((r, i) => r.kind === 'paragraph' && r.paragraph === 3 && r.tableRow === i + 1)
      )
    case 'pptx':
      return (
        body === '演示甲\n演示乙' &&
        regions.every((r, i) => r.kind === 'slide' && r.slide === i + 1 && r.shape === 11 + i)
      )
  }
}

export function doclingParser(config: Config): ContextParser<ContextSourceMap> {
  const url = endpoint(config)
  const { key, timeoutMs, concurrency, version } = config
  const allowed = (Object.keys(media) as Format[]).filter((f) => url && config.formats.includes(f))
  const health = new Map<Format, { until: number; ready: boolean }>()
  const available = () =>
    allowed.filter((f) => {
      const cached = health.get(f)
      return cached?.ready && cached.until > performance.now()
    })
  let active = 0

  async function convert(
    format: Format,
    bytes: Buffer,
    signal: AbortSignal,
    original = inspect(format, bytes),
  ) {
    const image = format === 'jpeg' || format === 'png'
    const ocr = image || (format === 'pdf' && !original.native)
    const form = new FormData()
    form.set('files', new Blob([new Uint8Array(bytes)], { type: media[format] }), 'input.' + format)
    form.set('from_formats', image ? 'image' : format)
    form.set('to_formats', 'json')
    form.set('image_export_mode', 'placeholder')
    form.set('include_images', 'false')
    form.set('abort_on_error', 'true')
    form.set('document_timeout', String(timeoutMs / 1000))
    form.set('do_ocr', String(ocr))
    if (ocr) {
      form.set('ocr_lang', 'zh-Hans')
    }
    signal.throwIfAborted()
    const response = await fetch(url!, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal,
      headers: { Accept: 'application/json', ...(key && { 'X-Api-Key': key }) },
    })
    const json = await read(response)
    signal.throwIfAborted()
    const result = convertDocument(json, original, version, ocr)
    signal.throwIfAborted()
    return result
  }

  // 同一实例只缓存本次部署的探测结果。最多五个待测格式，与上传共享并发上限。
  async function probe(signal: AbortSignal, queue: Format[]) {
    async function worker(): Promise<void> {
      if (signal.aborted || active >= concurrency) {
        return
      }
      const format = queue.shift()
      if (!format) {
        return
      }
      active++
      let ready = false
      try {
        const result = await convert(format, samples[format], signal)
        ready = verifiedSample(format, result, format === 'pdf')
        if (ready && format === 'pdf') {
          ready = verifiedSample(format, await convert('pdf', samples.scan, signal), false)
        }
      } catch {
        ready = false
      } finally {
        active--
      }
      if (!signal.reason || signal.reason.name === 'TimeoutError') {
        health.set(format, { ready, until: performance.now() + (ready ? 60_000 : 10_000) })
      }
      return worker()
    }
    await Promise.all(Array.from({ length: Math.min(queue.length, concurrency - active) }, worker))
  }

  let probing:
    | {
        controller: AbortController
        promise: Promise<void>
        waiting: number
        queue: Format[]
        scheduled: Set<Format>
      }
    | undefined
  async function refresh(
    signal: AbortSignal,
    requested?: ContextFileFormat,
  ): Promise<readonly ContextFileFormat[]> {
    signal.throwIfAborted()
    const queue = allowed.filter(
      (f) => (!requested || requested === f) && (health.get(f)?.until ?? 0) <= performance.now(),
    )
    if (!queue.length) {
      return available()
    }
    if (!probing) {
      const scheduled = new Set(queue)
      const controller = new AbortController()
      const promise = probe(
        AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
        queue,
      ).finally(() => {
        if (probing?.controller === controller) {
          probing = undefined
        }
      })
      probing = { controller, promise, queue, scheduled, waiting: 0 }
    } else {
      for (const format of queue) {
        if (!probing.scheduled.has(format)) {
          probing.scheduled.add(format)
          probing.queue.push(format)
        }
      }
    }
    const group = probing
    group.waiting++
    const aborted = Promise.withResolvers<never>()
    const cancel = () => aborted.reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([group.promise, aborted.promise])
      signal.throwIfAborted()
      return available()
    } finally {
      signal.removeEventListener('abort', cancel)
      if (--group.waiting === 0 && signal.aborted) {
        group.controller.abort()
        if (probing === group) {
          probing = undefined
        }
      }
    }
  }

  return {
    get formats() {
      return available()
    },
    refresh,
    async parse(format, input, signal) {
      signal.throwIfAborted()
      const selected = allowed.find((f) => f === format)
      if (!selected || !input.length || input.length > 16 * 1024 * 1024) {
        throw new Error('文档格式或大小无效')
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])

      if (
        !available().includes(selected) &&
        !(await refresh(deadline, selected)).includes(selected)
      ) {
        throw new Error('文档格式暂不可用')
      }
      if (active >= concurrency) {
        throw new Error('文档解析器忙')
      }
      const bytes = Buffer.from(input)
      let original
      try {
        original = inspect(selected, bytes)
      } catch {
        throw new Error('无法核对原件')
      }
      active++
      try {
        return await convert(selected, bytes, deadline, original)
      } catch {
        signal.throwIfAborted()
        health.delete(selected)
        throw new Error('文档转换失败，请核对原件和服务状态')
      } finally {
        active--
      }
    },
  }
}
