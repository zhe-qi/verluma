import { expect, it, vi } from 'vitest'

import { openLedger } from './ledger.ts'
import {
  authorizedExtraction,
  authorizedRetrieval,
  retrievalTarget,
  type CallBudget,
  ModelCallError,
  extractionTarget,
  hostedModels,
  maximumCharge,
  money,
  verifiedExtractionUsage,
} from './models.ts'

const completion = {
  model: 'deepseek-flash',
  usage: { prompt_tokens: 120, completion_tokens: 1024, total_tokens: 1144 },
  choices: [
    { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"extracts":[]}' } },
  ],
}
const receipt = {
  purpose: 'generate',
  model: 'deepseek-flash',
  input: 120,
  cached: 0,
  output: 1024,
  costCny: '0.008432',
}
const signal = new AbortController().signal

function mockModels() {
  type Ticket = ReturnType<CallBudget['reserve']>
  const finish = vi.fn<Ticket['finish']>()
  const fail = vi.fn<Ticket['fail']>()
  const reserve = vi.fn<CallBudget['reserve']>(() => ({ finish, fail }))
  const request = vi.fn<typeof fetch>()
  const provider = hostedModels({
    keys: { deepseek: 'mock-generation', siliconflow: 'mock-retrieval' },
    budget: { reserve },
    fetch: request,
    timeoutMs: 4000,
  })
  return { provider, request, reserve, finish, fail }
}

it('检索授权逐项核对硅基流动模型、端点、维度与费率，只允许已声明的目标', () => {
  const { provider, request, reserve } = mockModels()
  expect(authorizedRetrieval(provider)).toBe(true)
  expect(authorizedRetrieval(undefined)).toBe(false)
  for (const name of Object.keys(retrievalTarget)) {
    const retrieval = { ...retrievalTarget, [name]: '另一个目标' }
    expect(authorizedRetrieval({ ...provider, retrieval })).toBe(false)
  }
  const extra = { ...retrievalTarget, alternate: '其他目标' }
  expect(authorizedRetrieval({ ...provider, retrieval: extra })).toBe(false)
  expect(reserve).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('仅授权逐项匹配固定生成目标且具有生成能力的适配器', () => {
  const { provider, request, reserve } = mockModels()
  expect(Object.isFrozen(extractionTarget)).toBe(true)
  expect(extractionTarget).toMatchObject({
    destination: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    purpose: 'generate',
    policy: 'deepseek-extract-text-v1',
    pricingVersion: expect.any(String),
  })
  expect(provider.extraction).toBe(extractionTarget)
  expect(authorizedExtraction(provider)).toBe(true)
  expect(authorizedExtraction({ ...provider, extraction: { ...extractionTarget } })).toBe(true)
  const ambiguous = { ...extractionTarget, fallback: 'siliconflow' }
  expect(authorizedExtraction({ ...provider, extraction: ambiguous })).toBe(false)
  expect(authorizedExtraction({ generate: provider.generate })).toBe(false)
  expect(authorizedExtraction({ extraction: extractionTarget })).toBe(false)
  const retrieval = hostedModels({
    keys: { siliconflow: '模拟检索' },
    budget: { reserve },
    fetch: request,
    timeoutMs: 4000,
  })
  expect(retrieval.extraction).toBeUndefined()
  expect(authorizedExtraction(retrieval)).toBe(false)
  for (const key of Object.keys(extractionTarget)) {
    const extraction = { ...extractionTarget, [key]: '另一个目标' }
    expect(authorizedExtraction({ ...provider, extraction })).toBe(false)
  }
  expect(reserve).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('只接受结构完整、词元在限额内且能按固定单价复算的生成用量', () => {
  const valid = { ...receipt, elapsedMs: 5 }
  expect(verifiedExtractionUsage(valid)).toBe(true)
  expect(verifiedExtractionUsage({ ...valid, input: 1_048_576, costCny: '2.105344' })).toBe(true)
  expect(
    verifiedExtractionUsage({ ...valid, input: 1500, cached: 500, output: 20, costCny: '0.00218' }),
  ).toBe(true)
  for (const invalid of [
    null,
    [],
    {},
    { ...valid, purpose: 'rerank' },
    { ...valid, model: 'other-model' },
    { ...valid, model: 'other-model', costCny: '7', input: 999999 },
    { ...valid, elapsedMs: -1 },
    { ...valid, elapsedMs: 1.1 },
    { ...valid, input: 0 },
    { ...valid, input: 1_048_577, cached: 1_048_577, output: 1, costCny: '0.04195108' },
    { ...valid, input: 3, output: 1025, costCny: '0.008206' },
    { ...valid, cached: -1 },
    { ...valid, cached: 121 },
    { ...valid, output: NaN },
    { ...valid, input: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, extra: '私密输入' },
    { ...valid, costCny: '0.00843199' },
    { ...valid, costCny: '0.008432001' },
    { ...valid, costCny: 0.008432 },
    { ...valid, costCny: '8.432e-3' },
  ]) {
    expect(verifiedExtractionUsage(invalid)).toBe(false)
  }
})

it.each(['deepseek-flash', 'DeepSeek-V4.1-Flash-1214', 'deepseek-v4.1-flash-1214'])(
  '只把已核对的生成模型 %s 记为固定计价品种',
  async (model) => {
    const { provider, request, reserve, finish } = mockModels()
    request.mockResolvedValueOnce(Response.json({ ...completion, model }))
    const result = await provider.generate!('合成输入', signal)
    expect(result.usage).toMatchObject(receipt)
    expect(verifiedExtractionUsage(result.usage)).toBe(true)
    expect(request.mock.calls[0]?.[0]).toBe(extractionTarget.destination)
    const init = request.mock.calls[0]?.[1]
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer mock-generation')
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).toMatchObject({
      model: extractionTarget.model,
      max_tokens: 1024,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
    })
    expect(reserve).toHaveBeenCalledBefore(request)
    expect(reserve).toHaveBeenCalledExactlyOnceWith('generate', 210534400n)
    expect(finish).toHaveBeenCalledTimes(1)
  },
)

it.each([
  { name: '替换模型', patch: { model: 'other-model' } },
  { name: '同系列其他版本', patch: { model: 'deepseek-v4.1-flash-9999' } },
  { name: '缺失生成模型', patch: { model: undefined } },
  {
    name: '缓存掩盖超长输入',
    patch: {
      usage: {
        prompt_tokens: 1_048_577,
        prompt_cache_hit_tokens: 1_048_577,
        completion_tokens: 1,
        total_tokens: 1_048_578,
      },
    },
  },
  {
    name: '输出超过请求上限',
    patch: { usage: { prompt_tokens: 3, completion_tokens: 1025, total_tokens: 1028 } },
  },
  {
    name: '缓存命中和未命中数不符',
    patch: {
      usage: {
        ...completion.usage,
        prompt_cache_hit_tokens: 119,
        prompt_cache_miss_tokens: 3,
      },
    },
  },
])('生成响应出现「$name」时不冒用指定模型结算', async ({ patch }) => {
  const { provider, request, finish, fail } = mockModels()
  request.mockResolvedValueOnce(Response.json({ ...completion, ...patch }))
  await expect(provider.generate!('合成输入', signal)).rejects.toMatchObject({
    name: 'ModelCallError',
    outstandingCny: '2.105344',
  })
  expect(finish).not.toHaveBeenCalled()
  expect(fail).toHaveBeenCalledExactlyOnceWith(200, true)
})

it.each([
  { name: '截断', choice: { finish_reason: 'length' } },
  { name: '非法 JSON', choice: { message: { role: 'assistant', content: '私密输入' } } },
  { name: '非对象 JSON', choice: { message: { role: 'assistant', content: '[]' } } },
  { name: '错误索引', choice: { index: 3 } },
  { name: '错误角色', choice: { message: { role: 'user', content: '{}' } } },
])('生成内容「$name」后仍携带已结算回执', async ({ choice }) => {
  const { provider, request, finish, fail } = mockModels()
  request.mockResolvedValueOnce(
    Response.json({
      ...completion,
      choices: [{ ...completion.choices[0], ...choice }],
    }),
  )
  await expect(provider.generate!('合成输入', signal)).rejects.toMatchObject({
    name: 'ModelCallError',
    usage: receipt,
    outstandingCny: '0',
  })
  expect(finish).toHaveBeenCalledExactlyOnceWith({ input: 120, cached: 0, output: 1024 }, 843200n)
  expect(fail).not.toHaveBeenCalled()
})

it('实际响应来自其他端点时即使模型与用量相符也不按原端点结算', async () => {
  const { provider, request, finish, fail } = mockModels()
  const response = Response.json(completion)
  Object.defineProperty(response, 'url', { value: 'https://api.siliconflow.cn/v1/rerank' })
  request.mockResolvedValueOnce(response)
  await expect(provider.generate!('合成输入', signal)).rejects.toMatchObject({
    name: 'ModelCallError',
    outstandingCny: '2.105344',
  })
  expect(finish).not.toHaveBeenCalled()
  expect(fail).toHaveBeenCalledExactlyOnceWith(200, true)
})

it('发出后取消时，无响应保留预留，有迟到回执只结算不交付', async () => {
  const { provider, request, finish, fail } = mockModels()
  const aborted = new AbortController()
  request.mockImplementationOnce(
    (_target, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('请求中止')), { once: true })
      }),
  )
  const pending = provider.generate!('合成输入', aborted.signal)
  aborted.abort()
  await expect(pending).rejects.toMatchObject({
    name: 'ModelCallError',
    outstandingCny: '2.105344',
  })
  expect(fail).toHaveBeenCalledExactlyOnceWith(0, false)
  expect(finish).not.toHaveBeenCalled()

  const late = new AbortController()
  request.mockResolvedValueOnce(Response.json(completion))
  const returned = provider.generate!('合成输入', late.signal)
  late.abort()
  await expect(returned).rejects.toMatchObject({
    name: 'ModelCallError',
    outstandingCny: '0',
    usage: receipt,
  })
  expect(finish).toHaveBeenCalledExactlyOnceWith({ input: 120, cached: 0, output: 1024 }, 843200n)
  expect(fail).toHaveBeenCalledTimes(1)
})

it('预留拒绝、提前中止和非法输入不外发也不挂账', async () => {
  const { provider, request, reserve, fail } = mockModels()
  reserve.mockImplementationOnce(() => {
    throw new Error('预算不足')
  })
  const refused = { name: 'ModelCallError', outstandingCny: '0' }
  await expect(provider.generate!('合成输入', signal)).rejects.toMatchObject(refused)
  await expect(provider.generate!('合成输入', AbortSignal.abort())).rejects.toMatchObject(refused)
  await expect(provider.generate!(' ', signal)).rejects.toMatchObject(refused)
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(request).not.toHaveBeenCalled()
  expect(fail).not.toHaveBeenCalled()
})

it('替换账本未交回可结算的预留票据时不发送请求', async () => {
  const reserve = vi.fn<CallBudget['reserve']>()
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(completion))
  const provider = hostedModels({
    keys: { deepseek: 'mock-generation' },
    budget: { reserve },
    fetch: request,
    timeoutMs: 4000,
  })
  await expect(provider.generate!('合成输入', signal)).rejects.toMatchObject({
    name: 'ModelCallError',
    outstandingCny: '0',
  })
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(request).not.toHaveBeenCalled()
})

it('发出后超时或响应无法读取时保留全额，账本异常不遮蔽未结金额', async () => {
  const { provider, request, reserve, finish, fail } = mockModels()
  request
    .mockRejectedValueOnce(new Error('私密输入'))
    .mockResolvedValueOnce(new Response('{'))
    .mockResolvedValueOnce(Response.json(completion))
  finish.mockImplementationOnce(() => {
    throw new Error('结算状态不明')
  })
  fail.mockImplementationOnce(() => {
    throw new Error('写入失败')
  })
  const unknown = {
    name: 'ModelCallError',
    message: '指定模型调用或结果校验失败',
    outstandingCny: '2.105344',
  }
  await expect(provider.generate!('超时', signal)).rejects.toMatchObject({
    ...unknown,
    cause: new Error('无法写入失败回执，原预留仍未结算'),
  })
  await expect(provider.generate!('响应无效', signal)).rejects.toMatchObject(unknown)
  await expect(provider.generate!('结算失败', signal)).rejects.toMatchObject(unknown)
  expect(reserve).toHaveBeenCalledTimes(3)
  expect(finish).toHaveBeenCalledTimes(1)
  expect(fail.mock.calls).toEqual([
    [0, false],
    [200, true],
    [200, true],
  ])
})

it('硅基流动只允许固定用途对应的响应，缺少模型名时仍校验端点、用量与数据结构', async () => {
  const { provider, request, finish, fail } = mockModels()
  const vector = {
    usage: { prompt_tokens: 10, total_tokens: 10 },
    data: [{ index: 0, embedding: Array.from({ length: 1024 }, () => 0.1) }],
  }
  const ranked = { usage: { total_tokens: 10 }, results: [{ index: 0, relevance_score: 0.7 }] }
  request
    .mockResolvedValueOnce(Response.json(vector))
    .mockResolvedValueOnce(Response.json({ ...vector, model: 'Qwen/Qwen3-Reranker-8B' }))
    .mockResolvedValueOnce(Response.json({ ...ranked, model: 'deepseek-flash' }))
    .mockResolvedValueOnce(Response.json({ ...ranked, meta: { tokens: { input_tokens: -1 } } }))
    .mockResolvedValueOnce(
      Response.json({ ...vector, usage: { prompt_tokens: 999, total_tokens: 10 } }),
    )
  const result = await provider.embed!(['合成输入'], signal)
  expect(result.usage).toMatchObject({
    purpose: 'embed',
    model: 'Qwen/Qwen3-Embedding-8B',
    costCny: '0.0000028',
  })
  const unknown = { name: 'ModelCallError', outstandingCny: '0.00917504' }
  await expect(provider.embed!(['合成输入'], signal)).rejects.toMatchObject(unknown)
  await expect(provider.rerank!('查询', ['材料'], signal)).rejects.toMatchObject(unknown)
  await expect(provider.rerank!('查询', ['材料'], signal)).rejects.toMatchObject(unknown)
  await expect(provider.embed!(['合成输入'], signal)).rejects.toMatchObject(unknown)
  expect(finish).toHaveBeenCalledTimes(1)
  expect(fail).toHaveBeenCalledTimes(4)
  expect(
    request.mock.calls.every(
      ([target, init]) =>
        typeof target === 'string' &&
        target.startsWith('https://api.siliconflow.cn/v1/') &&
        new Headers(init?.headers).get('Authorization') === 'Bearer mock-retrieval',
    ),
  ).toBe(true)
})

it('限额、恶意回显、错误计量与超时不释放最坏费用，密钥和正文不进入记录', async ({
  onTestFinished,
}) => {
  const ledger = openLedger(':memory:', { deepseek: '20', siliconflow: '1' })
  onTestFinished(() => ledger.close())
  ledger.confirmDeepSeek('5')
  const fake = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: '私密输入' }, { status: 402 }))
  const provider = hostedModels({
    budget: ledger,
    keys: { siliconflow: '凭据', deepseek: '凭据' },
    timeoutMs: 4000,
    fetch: fake,
  })
  await expect(provider.embed!(['特定输入'], signal)).rejects.toThrow('指定模型调用或结果校验失败')
  await expect(provider.rerank!('查询', ['语料'], signal)).rejects.toThrow('预算')
  expect(fake).toHaveBeenCalledTimes(1)
  fake.mockResolvedValueOnce(
    Response.json({
      model: 'deepseek-flash',
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 0 },
    }),
  )
  await expect(provider.generate!('私密输入', signal)).rejects.toThrow('指定模型调用或结果校验失败')
  expect(ledger.report().platforms[0]).toMatchObject({
    paused: true,
    outstanding: money(maximumCharge('generate', 1)),
  })
  expect(JSON.stringify(ledger.report())).not.toMatch(/私密输入|特定输入|凭据/)
})

it('按索引恢复精排顺序，拒绝重复下标、缺项、截断和非指定地址', async ({ onTestFinished }) => {
  const ledger = openLedger(':memory:', { deepseek: '20', siliconflow: '1' })
  onTestFinished(() => ledger.close())
  const ok = { index: 1, relevance_score: 0.7 }
  const usage = { total_tokens: 10 }
  const fake = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ usage, results: [ok, { index: 0, relevance_score: 0.1 }] }),
    )
    .mockResolvedValueOnce(Response.json({ usage, results: [ok, ok] }))
    .mockResolvedValueOnce(Response.json({ usage, data: [] }))
    .mockResolvedValueOnce(
      Response.json({
        model: 'deepseek-flash',
        usage: completion.usage,
        choices: [{ finish_reason: 'length', message: { content: '截断' } }],
      }),
    )
  const provider = hostedModels({
    budget: ledger,
    keys: { siliconflow: '模拟', deepseek: '模拟' },
    timeoutMs: 4000,
    fetch: fake,
  })
  ledger.confirmDeepSeek('10')
  expect((await provider.rerank!('查询', ['第一', '第二'], signal)).value).toEqual([0.1, 0.7])
  await expect(provider.rerank!('查询', ['第一', '第二'], signal)).rejects.toThrow(ModelCallError)
  await expect(provider.embed!(['第一'], signal)).rejects.toThrow(ModelCallError)
  await expect(provider.generate!('研究问题', signal)).rejects.toMatchObject({
    name: 'ModelCallError',
    usage: receipt,
    outstandingCny: '0',
  })
  expect(ledger.report().platforms[0]).toMatchObject({ settled: receipt.costCny, paused: false })
  expect(ledger.report().platforms.map((p) => p.outstanding)).toEqual(['0', '0'])
  expect(
    fake.mock.calls.every(
      ([target, init]) =>
        typeof target === 'string' &&
        /^https:\/\/api\.(siliconflow\.cn|deepseek\.com)\//.test(target) &&
        init?.redirect === 'error',
    ),
  ).toBe(true)
  await expect(provider.embed!(['不会外发'], AbortSignal.abort())).rejects.toThrow(ModelCallError)
  expect(fake).toHaveBeenCalledTimes(4)
})

it('精排按 meta.billed_units 与 meta.tokens 中较大用量结算，不假设返回嵌入协议', async ({
  onTestFinished,
}) => {
  const ledger = openLedger(':memory:', { deepseek: '0', siliconflow: '1' })
  onTestFinished(() => ledger.close())
  const data = {
    meta: {
      tokens: { input_tokens: 152, output_tokens: 0, image_tokens: 0 },
      billed_units: { input_tokens: 160, output_tokens: 0, image_tokens: 0, search_units: 1 },
    },
    results: [{ index: 0, relevance_score: 0.8 }],
  }
  const fake = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(data))
  const provider = hostedModels({
    budget: ledger,
    keys: { siliconflow: '模拟' },
    timeoutMs: 4000,
    fetch: fake,
  })
  const result = await provider.rerank!('查询', ['样例'], new AbortController().signal)
  expect(result.usage).toMatchObject({ input: 160, output: 0, costCny: '0.0000448' })
})
