import { once } from 'node:events'
import { createServer } from 'node:http'

import { expect, it, vi } from 'vitest'

import { hindsightProvider, preferenceLabels } from './hindsight.ts'

const config = {
  mode: 'remote',
  url: 'https://memory.invalid/',
  key: 'test-only',
  approved: true,
} as const
const bank = crypto.randomUUID()
const document = crypto.randomUUID()
const signal = new AbortController().signal
const saved = {
  success: true,
  bank_id: bank,
  items_count: 1,
  async: false,
  usage: { total_tokens: 0 },
}
const removed = { success: true, document_id: document, message: '已删除', memory_units_deleted: 1 }
function mockFetch() {
  return vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('意外请求'))
}
const healthy = () => Response.json({ status: 'healthy' })

it('关闭、未确认、无凭证、地址异常和非回环明文配置均不注册，创建提供方不发请求', () => {
  using request = mockFetch()
  for (const overrides of [
    { mode: 'disabled' as const },
    { approved: false },
    { key: undefined },
    { key: ' ' },
    { key: 'bad\nkey' },
    { url: undefined },
    { url: 'invalid' },
    { url: 'https:memory.invalid' },
    { url: 'http://memory.invalid' },
    { url: 'https://user:pass@memory.invalid' },
    { url: 'https://memory.invalid?token=1' },
    { url: 'https://memory.invalid/#key' },
    { url: 'file:///tmp' },
  ]) {
    expect(hindsightProvider({ ...config, ...overrides })).toBeUndefined()
  }
  expect(hindsightProvider(config)).toBeDefined()
  expect(request).not.toHaveBeenCalled()
})

it('不接受外部路径、自由文本、偏好键或已取消请求，拒绝时连健康检查也跳过', async () => {
  using request = mockFetch()
  const provider = hindsightProvider(config)!
  await expect(provider.recall('../bank', signal)).rejects.toThrow('记忆服务不可用')
  await expect(provider.remove(bank, '../document', signal)).rejects.toThrow('无效的偏好来源')
  await Promise.all(
    ['table', '已经付款', preferenceLabels.table + '\n附加内容'].map((text) =>
      expect(provider.retain(bank, document, text, signal)).rejects.toThrow('无效的偏好来源'),
    ),
  )
  await expect(provider.recall(bank, AbortSignal.abort('敏感原因'))).rejects.toThrow('取消')
  expect(request).not.toHaveBeenCalled()
})

it('按需检查就绪、同步替换、固定查询和按文档删除，只交付去重的原始来源键', async () => {
  const fact = {
    id: crypto.randomUUID(),
    text: '远端正文不得交付',
    type: 'world',
    document_id: document,
  }
  using request = mockFetch()
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(
      Response.json({
        results: [
          fact,
          fact,
          { ...fact, document_id: null },
          { ...fact, document_id: '../other' },
          { ...fact, type: 'observation', document_id: crypto.randomUUID() },
          { ...fact, type: 'experience', document_id: crypto.randomUUID() },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json(removed))
  const provider = hindsightProvider(config)!
  await provider.retain(bank, document, preferenceLabels.table, signal)
  expect(await provider.recall(bank, signal)).toEqual([document])
  await provider.remove(bank, document, signal)
  const base = config.url + 'v1/default/banks/' + bank
  expect(
    request.mock.calls.map(([url, init]) => [
      url,
      init?.method,
      typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    ]),
  ).toEqual([
    [config.url + 'health', 'GET', undefined],
    [
      base + '/memories',
      'POST',
      {
        items: [{ content: '对比时优先使用表格', document_id: document, update_mode: 'replace' }],
        async: false,
      },
    ],
    [
      base + '/memories/recall',
      'POST',
      {
        query: '用户在对比、解释概念和总结时的展示偏好',
        types: ['world'],
        budget: 'low',
        max_tokens: 800,
        trace: false,
        include: { entities: null, chunks: null, source_facts: null },
      },
    ],
    [base + '/documents/' + document, 'DELETE', undefined],
  ])
  for (const [, init] of request.mock.calls) {
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-only')
  }
})

it('就绪检查失败阻断写入，失败后下次调用复查，缓存到期重新探测', async () => {
  using clock = vi.spyOn(performance, 'now').mockReturnValue(1)
  using request = mockFetch()
    .mockResolvedValueOnce(Response.json({ status: 'unhealthy' }))
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(Response.json({ results: [] }))
    .mockRejectedValueOnce(new Error('私密异常'))
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(Response.json(removed))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
  const provider = hindsightProvider(config)!
  await expect(provider.retain(bank, document, preferenceLabels.list, signal)).rejects.toThrow(
    '记忆服务不可用',
  )
  expect(await provider.recall(bank, signal)).toEqual([])
  await expect(provider.recall(bank, signal)).rejects.toThrow(/^记忆服务不可用$/)
  await provider.remove(bank, document, signal)
  clock.mockReturnValue(31_000)
  await expect(provider.recall(bank, signal)).rejects.toThrow('记忆服务不可用')
  expect(
    request.mock.calls.map(([url]) => (typeof url === 'string' ? url : '').split('/').at(-1)),
  ).toEqual(['health', 'health', 'recall', 'recall', 'health', document, 'health'])
})

it.each([
  Response.json({ ...saved, async: true }),
  Response.json({ ...saved, success: false }),
  Response.json({ ...saved, items_count: 0 }),
  Response.json({ ...saved, bank_id: document }),
  Response.json({ ...saved, operation_id: document }),
  Response.json(saved, { status: 202 }),
])('拒绝异步、失败、数量错误、错库和状态码不匹配的写入回执 %#', async (reply) => {
  using request = mockFetch().mockResolvedValueOnce(healthy()).mockResolvedValueOnce(reply)
  await expect(
    hindsightProvider(config)!.retain(bank, document, preferenceLabels.examples, signal),
  ).rejects.toThrow('记忆服务不可用')
  expect(request).toHaveBeenCalledTimes(2)
})

it('发现异常生成用量后停止读写，保留清理能力', async () => {
  using request = mockFetch()
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(
      Response.json({ ...saved, usage: { total_tokens: 0, thoughts_tokens: 1 } }),
    )
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(Response.json(removed))
  const provider = hindsightProvider(config)!
  await expect(
    provider.retain(bank, document, preferenceLabels.definition, signal),
  ).rejects.toThrow('记忆服务不可用')
  await expect(provider.recall(bank, signal)).rejects.toThrow('记忆服务不可用')
  await expect(provider.retain(bank, document, preferenceLabels.checklist, signal)).rejects.toThrow(
    '记忆服务不可用',
  )
  expect(request).toHaveBeenCalledTimes(2)
  await provider.remove(bank, document, signal)
  expect(request).toHaveBeenCalledTimes(4)
})

it.each([
  Response.json({ ...removed, success: false }),
  Response.json({ ...removed, document_id: bank }),
  Response.json({ detail: 'Not Found' }, { status: 404 }),
  Response.json({ detail: 'Document not found' }, { status: 403 }),
  Response.json({ success: true }),
])('删除失败、文档不匹配、路由缺失或鉴权失败均不确认清理 %#', async (reply) => {
  using request = mockFetch().mockResolvedValueOnce(healthy()).mockResolvedValueOnce(reply)
  await expect(hindsightProvider(config)!.remove(bank, document, signal)).rejects.toThrow(
    '记忆服务不可用',
  )
  expect(request).toHaveBeenCalledTimes(2)
})

it('重复删除接受官方文档缺失响应', async () => {
  using request = mockFetch()
    .mockResolvedValueOnce(healthy())
    .mockResolvedValueOnce(Response.json({ detail: 'Document not found' }, { status: 404 }))
  await expect(hindsightProvider(config)!.remove(bank, document, signal)).resolves.toBeUndefined()
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  new Response('无法解析的敏感正文', { headers: { 'Content-Type': 'application/json' } }),
  Response.json({ results: null }),
  Response.json({ results: [{ document_id: document }] }),
  Response.json({ results: [], extra: '字'.repeat(25_000) }),
  Response.json({ results: [] }, { headers: { 'Content-Length': '100000' } }),
  Response.json({ results: Array.from({ length: 129 }, () => ({ id: document, text: '无效' })) }),
])('拒绝损坏、超限或形状异常的召回结果，不泄漏响应原文 %#', async (reply) => {
  using request = mockFetch().mockResolvedValueOnce(healthy()).mockResolvedValueOnce(reply)
  await expect(hindsightProvider(config)!.recall(bank, signal)).rejects.toThrow(/^记忆服务不可用$/)
  expect(request).toHaveBeenCalledTimes(2)
})

it('调用方在健康检查期间取消时停止后续写入，不暴露取消原因', async () => {
  const controller = new AbortController()
  using request = mockFetch().mockImplementationOnce(async () => {
    controller.abort(new Error('敏感原因'))
    return healthy()
  })
  await expect(
    hindsightProvider(config)!.retain(bank, document, preferenceLabels.list, controller.signal),
  ).rejects.toThrow(/^记忆请求已取消$/)
  expect(request).toHaveBeenCalledTimes(1)
})

it('本地 HTTP 模拟重定向和停滞的分块响应，禁止跳转且召回整体限时', async () => {
  const paths: string[] = []
  await using server = createServer((req, res) => {
    paths.push(req.url!)
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"healthy"}')
    } else if (req.url?.endsWith('/recall')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).write('{"results":')
    } else {
      res.writeHead(307, { Location: '/redirect' }).end()
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('未取得测试端口')
  }
  const provider = hindsightProvider({ ...config, url: 'http://127.0.0.1:' + address.port })!
  await expect(provider.retain(bank, document, preferenceLabels.summary, signal)).rejects.toThrow(
    '记忆服务不可用',
  )
  await expect(provider.recall(bank, signal)).rejects.toThrow('超时')
  expect(paths.map((path) => path.split('/').at(-1))).toEqual([
    'health',
    'memories',
    'health',
    'recall',
  ])
})
