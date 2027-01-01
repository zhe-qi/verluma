import { z } from 'zod'

export interface MemoryProvider {
  retain(bank: string, document: string, preference: string, signal: AbortSignal): Promise<void>
  recall(bank: string, signal: AbortSignal): Promise<readonly string[]>
  remove(bank: string, document: string, signal: AbortSignal): Promise<void>
}

export const preferenceLabels = {
  table: '对比时优先使用表格',
  list: '对比时优先使用列表',
  examples: '解释概念时附上例子',
  definition: '解释概念时先给出定义',
  checklist: '总结时列出行动清单',
  summary: '总结时先给出要点',
} as const

const preferences = new Set<string>(Object.values(preferenceLabels))
const id = z.uuidv4()
const health = z.object({ status: z.literal('healthy') })
const retained = z.object({
  success: z.literal(true),
  bank_id: id,
  items_count: z.literal(1),
  async: z.literal(false),
  operation_id: z.null().optional(),
  operation_ids: z.null().optional(),
  usage: z.record(z.string(), z.number().nonnegative()).nullish(),
})
const recalled = z.object({
  results: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        type: z.string().nullish(),
        document_id: z.string().nullish(),
      }),
    )
    .max(128),
})
const removed = z.object({
  success: z.literal(true),
  document_id: id,
  message: z.string(),
  memory_units_deleted: z.int().nonnegative(),
})
const absent = z.strictObject({ detail: z.literal('Document not found') })

async function readJson(response: Response): Promise<unknown> {
  const limit = 64 * 1024
  if (
    !response.body ||
    response.redirected ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
    Number(response.headers.get('content-length')) > limit
  ) {
    await response.body?.cancel()
    throw new Error('记忆响应无效')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) {
      throw new Error('记忆响应超限')
    }
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

export function hindsightProvider(config: {
  mode: 'disabled' | 'remote'
  url?: string
  key?: string
  approved: boolean
}): MemoryProvider | undefined {
  if (config.mode !== 'remote' || config.approved !== true || !config.url || !config.key) {
    return
  }
  const url = URL.parse(config.url)
  if (
    !url ||
    !/^https?:\/\/[^/]/i.test(config.url) ||
    url.username ||
    url.password ||
    /[?#\\\s]/.test(config.url) ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
    !/^[!-~]+$/.test(config.key)
  ) {
    return
  }
  const base = url.href.replace(/\/$/, '')
  const headers = { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' }
  let healthyUntil = 0
  let unexpectedUsage = false

  async function call<T>(
    bank: string,
    path: string,
    body: object | undefined,
    signal: AbortSignal,
    timeout: number,
    decode: (value: unknown) => T,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(timeout)
    const stop = AbortSignal.any([signal, deadline])
    const request = async (method: 'GET' | 'POST' | 'DELETE', route: string, data?: object) => {
      stop.throwIfAborted()
      const response = await fetch(base + route, {
        method,
        headers,
        ...(data && { body: JSON.stringify(data) }),
        signal: stop,
        redirect: 'error',
      })
      // 只有文档接口明确返回该文档不存在，才可确认重复清理。
      if (method === 'DELETE' && response.status === 404) {
        absent.parse(await readJson(response))
        return undefined
      }
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error('记忆请求失败')
      }
      return readJson(response)
    }
    try {
      id.parse(bank)
      if (unexpectedUsage && body) {
        throw new Error('记忆用量异常')
      }
      if (performance.now() >= healthyUntil) {
        health.parse(await request('GET', '/health'))
        healthyUntil = performance.now() + 30_000
      }
      const value = await request(
        body ? 'POST' : 'DELETE',
        '/v1/default/banks/' + bank + path,
        body,
      )
      const result = decode(value)
      stop.throwIfAborted()
      return result
    } catch {
      // 不传播可能包含偏好、请求路径、密钥或远端正文的错误及取消原因。
      if (signal.aborted) {
        throw new Error('记忆请求已取消')
      }
      healthyUntil = 0
      if (deadline.aborted) {
        throw new Error('记忆请求超时')
      }
      throw new Error('记忆服务不可用')
    }
  }

  return {
    async retain(bank, document, preference, signal) {
      if (!id.safeParse(document).success || !preferences.has(preference)) {
        throw new Error('无效的偏好来源')
      }
      const items = [{ content: preference, document_id: document, update_mode: 'replace' }]
      await call(bank, '/memories', { items, async: false }, signal, 10_000, (value) => {
        const receipt = retained.parse(value)
        if (Object.values(receipt.usage ?? {}).some((count) => count > 0)) {
          // 禁止继续提交偏好和查询，仍允许撤销远端文档。
          unexpectedUsage = true
          throw new Error('记忆用量异常')
        }
        if (receipt.bank_id !== bank) {
          throw new Error('记忆归属不符')
        }
      })
    },
    async recall(bank, signal) {
      const query = {
        query: '用户在对比、解释概念和总结时的展示偏好',
        types: ['world'],
        budget: 'low',
        max_tokens: 800,
        trace: false,
        include: { entities: null, chunks: null, source_facts: null },
      }
      return call(bank, '/memories/recall', query, signal, 1500, (value) => {
        const keys = new Set<string>()
        for (const row of recalled.parse(value).results) {
          if (row.type === 'world' && row.document_id && id.safeParse(row.document_id).success) {
            keys.add(row.document_id)
          }
        }
        return [...keys]
      })
    },
    async remove(bank, document, signal) {
      if (!id.safeParse(document).success) {
        throw new Error('无效的偏好来源')
      }
      await call(bank, '/documents/' + document, undefined, signal, 10_000, (value) => {
        if (value !== undefined && removed.parse(value).document_id !== document) {
          throw new Error('记忆来源不符')
        }
      })
    },
  }
}
