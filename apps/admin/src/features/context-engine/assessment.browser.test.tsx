import '@/styles/index.css'

import { useAuthStore } from '@/stores/auth-store'
import { toast, Toaster } from 'sonner'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import {
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  type ContextAssessment,
  type ContextEvidence,
} from '@verluma/contract'

import { mount } from './assessment-browser.fixture'
import { DocumentAnswer } from './document-answer'

const query = '华东的采购额度是多少？'
const button = (name: string) => page.getByRole('button', { name, exact: true })
const label = (name: string) => page.getByLabelText(name, { exact: true })
const text = (value: string) => page.getByText(value, { exact: true })
const run = button('核验依据')
const paid = button('使用 DeepSeek 摘录')
const detail = page.getByRole('dialog')
const launch = button('按任务核验依据')
const record: ContextEvidence = {
  ref: 'opaque:outside/native#rule/abc',
  revision: 'release-42',
  source: 'record',
  title: '区域额度说明',
  text: '有效期内额度为每次 300 元。',
  locations: [{ label: '外部核算台 · 额度调整记录 #18', kind: 'record' }],
  precision: 'exact',
  reviewRequired: false,
}

function response(extra: Partial<ContextAssessment> = {}) {
  return ContextAssessmentSchema.parse({
    version: 2,
    task: 'lookup',
    runId: crypto.randomUUID(),
    status: 'evidence',
    generation: 'g1',
    validAt: '2026-06-01T00:00:00Z',
    knownAt: '2026-06-02T00:00:00Z',
    rules: 'review-v1',
    evidence: [{ id: 'E1', item: record }],
    decisions: [
      { needId: 'locate-1', state: 'supported', evidenceIds: ['E1'], blocked: false, missing: [] },
    ],
    gaps: [],
    blocked: false,
    next: 'stop',
    extracts: [{ evidenceId: 'E1', quote: record.text }],
    trace: [{ reason: 'adapter', candidates: 3, added: 1, elapsedMs: 5 }],
    meter: {
      bytes: 210,
      inputTokens: 210,
      reservedTokens: 100,
      tokenizer: 'upperBound',
      candidates: 3,
      rounds: 1,
      elapsedMs: 19,
      calls: [],
      costCny: '0',
      fallback: false,
    },
    ...extra,
  })
}

async function start() {
  await expect.element(launch).toBeVisible()
  launch.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(label('原始问题')).toHaveFocus()
  await label('原始问题').fill(query)
}

async function choose(field: string, option: string) {
  await label(field).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

function fits() {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
}

test('写权限不授予任务读取能力，不预取外部资料', async () => {
  const { calls } = mount(['context:write'], () => ({ rows: [], formats: [] }))
  await expect.element(page.getByRole('region', { name: '知识库' })).toBeVisible()
  expect(launch.query()).toBeNull()
  expect(button('任务核验').query()).toBeNull()
  await expect.poll(() => calls.map(({ action }) => action)).toEqual(['catalog'])
})

test('键盘打开，原生记录无行号仍可复读，修订替换后清除旧结果和定位', async () => {
  await page.viewport(350, 640)
  let reads = 0
  const { calls, checkPrivacy } = mount(['context:read'], ({ action }) =>
    action === 'assess' ? response() : ++reads === 1 ? record : { ...record, revision: 'new' },
  )
  await start()
  expect(calls).toHaveLength(0)
  await run.click()
  await expect.element(text(record.text)).toBeVisible()
  expect(calls).toEqual([
    { action: 'assess', input: { version: 2, query, task: 'lookup', generate: false } },
  ])
  expect(document.body.textContent).not.toContain(record.ref)
  fits()
  await button('复读原文 · E1').click()
  await expect.element(detail.getByText(record.text)).toBeVisible()
  await expect.element(detail.getByText(record.locations[0]!.label)).toBeVisible()
  expect(detail.getByText(/UTF-8/).query()).toBeNull()
  expect(document.body.textContent).not.toContain(record.ref)
  fits()
  await userEvent.keyboard('{Escape}')
  await expect.element(detail).not.toBeInTheDocument()
  await button('复读原文 · E1').click()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  expect(text(record.text).query()).toBeNull()
  expect(text(record.locations[0]!.label).query()).toBeNull()
  expect(calls.slice(1)).toEqual(
    Array.from({ length: 2 }, () => ({ action: 'readEvidence', input: { ref: record.ref } })),
  )
  checkPrivacy()
  await button('返回快速检索').click()
  await expect.element(button('检索')).toBeVisible()
  await expect.element(launch).toHaveFocus()
})

test('外发只有明确设置正金额并确认后生效，复查、复读及新问题均不沿用付款授权', async () => {
  await page.viewport(340, 640)
  const billed = response().meter
  billed.costCny = '0.00001234'
  billed.calls = [
    {
      model: 'deepseek-flash',
      purpose: 'generate',
      input: 83,
      cached: 4,
      output: 12,
      costCny: billed.costCny,
      elapsedMs: 101,
    },
  ]
  const { calls, checkPrivacy } = mount(['context:read'], ({ action, input }) => {
    if (action === 'readEvidence') {
      return record
    }
    const request = ContextAssessmentInputSchema.parse(input)
    return request.generate
      ? response({ meter: billed, next: 'continueBatch', continuation: crypto.randomUUID() })
      : response()
  })
  await start()
  await paid.click()
  const consent = page.getByRole('alertdialog')
  const approve = consent.getByRole('button', { name: '同意本次外发并核验' })
  const amount = consent.getByLabelText('单次费用上限（元）')
  await expect.element(approve).toBeDisabled()
  fits()
  async function rejectAmount(invalid: string) {
    await amount.fill(invalid)
    await expect.element(approve).toBeDisabled()
  }
  await rejectAmount('0')
  await rejectAmount('0.00000000')
  await rejectAmount('1.123456789')
  await rejectAmount('12345678')
  await rejectAmount('1e2')
  await amount.fill('0.01')
  await consent.getByRole('button', { name: '取消' }).click()
  expect(calls).toHaveLength(0)
  await paid.click()
  await expect.element(amount).toHaveValue('')
  await amount.fill('0.01234567')
  await approve.click()
  await expect.element(text(record.text)).toBeVisible()
  expect(button('继续核验下一批').query()).toBeNull()
  expect(page.getByText(/费用预留尚未结算/).query()).toBeNull()
  const common = { version: 2, task: 'lookup', query }
  expect(calls[0]).toEqual({
    action: 'assess',
    input: {
      ...common,
      generate: true,
      budget: { maxCostCny: '0.01234567' },
    },
  })
  await text('补查过程与用量').click()
  await expect.element(page.getByText(/deepseek-flash.*0.00001234 元/)).toBeVisible()
  await expect.element(page.getByText(/外部来源.*3 个候选/)).toBeVisible()
  await button('复读原文 · E1').click()
  await expect.element(detail.getByText(record.text)).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await button('复查版本与权限').click()
  await expect.element(text(record.text)).toBeVisible()
  await label('原始问题').fill('新问题')
  expect(text(record.text).query()).toBeNull()
  await run.click()
  await expect.element(text(record.text)).toBeVisible()
  expect(calls.slice(1)).toEqual([
    { action: 'readEvidence', input: { ref: record.ref } },
    { action: 'assess', input: { ...common, generate: false, previousGeneration: 'g1' } },
    { action: 'assess', input: { ...common, query: '新问题', generate: false } },
  ])
  checkPrivacy()
})

test('统计明确金额精度、筛选、集合、双时间和各类预算，保留原始字符串和计算行', async () => {
  await page.viewport(375, 680)
  const id = crypto.randomUUID()
  const measure = {
    operation: 'average',
    column: '金额',
    unit: '元',
    scale: 3,
    filter: { column: '区域', equals: '华东' },
  } as const
  const { calls } = mount(['context:read'], () =>
    response({
      task: 'statistics',
      inventory: { visible: 1, processed: 1, complete: true },
      calculation: {
        ...measure,
        rounding: 'half-even',
        denominator: 1,
        value: '9007199254740993.001',
        inputs: [{ evidenceId: 'E1', sheet: '汇总', row: 12, value: '9007199254740993.001' }],
      },
    }),
  )
  await start()
  await choose('任务类型', '统计计算')
  await choose('统计方式', '平均值')
  await label('统计列').fill('金额')
  await label('单位').fill('元')
  await label('保留小数位数').fill('3')
  await label('筛选列（可选）').fill('区域')
  await run.click()
  await expect.element(page.getByText(/筛选列与筛选值需成对填写/)).toBeVisible()
  await label('筛选值（完全相等）').fill('华东')
  await text('资料范围与时间').click()
  await label('集合 ID（每行一个，最多 32 个）').fill(id)
  await label('待查方面（每行一项，最多 4 项）').fill('单位\n币种')
  await label('获知时刻（东八区）').fill('2026-06-02T08:00')
  await run.click()
  await expect.element(page.getByText(/填写获知时刻时还须/)).toBeVisible()
  await label('业务有效时刻（东八区）').fill('2026-06-01T08:00')
  await text('检索与交付预算').click()
  await label('最大输入字节数').fill('4096')
  await label('上下文总 Token').fill('8000')
  await label('历史 Token 预留').fill('0')
  await label('工具 Token 预留').fill('200')
  await label('输出 Token 预留').fill('1200')
  await label('时限（毫秒）').fill('3000')
  await label('候选上限').fill('100')
  await label('检索轮数上限').fill('4')
  await run.click()
  await expect.element(page.getByText(/请按各项范围填写整数/)).toBeVisible()
  expect(calls).toHaveLength(0)
  await label('检索轮数上限').fill('3')
  fits()
  await run.click()
  await expect.element(page.getByText(/金额 · 平均值 9007199254740993.001 元/)).toBeVisible()
  await text('查看计算明细').click()
  await expect.element(text('E1 · 汇总 · 第 12 行 · 9007199254740993.001')).toBeVisible()
  expect(calls[0]).toEqual({
    action: 'assess',
    input: {
      version: 2,
      task: 'statistics',
      query,
      measure,
      generate: false,
      collectionIds: [id],
      aspects: ['单位', '币种'],
      asOf: { validAt: '2026-06-01T08:00:00+08:00', knownAt: '2026-06-02T08:00:00+08:00' },
      budget: {
        maxBytes: 4096,
        maxTokens: 8000,
        historyTokens: 0,
        toolTokens: 200,
        outputTokens: 1200,
        deadlineMs: 3000,
        candidates: 100,
        rounds: 3,
      },
    },
  })
  fits()
})

test('六种非计算任务逐次清除结果，显示冲突、未核验的业务条件与阻断', async () => {
  const { calls, revoke } = mount(['context:read'], ({ input }) => {
    const { task } = ContextAssessmentInputSchema.parse(input)
    return response({
      task,
      status: 'partial',
      blocked: true,
      gaps: ['conflict', 'notChecked'],
      next: 'readBusinessState',
      decisions: [
        { needId: 'locate-1', state: 'conflict', evidenceIds: ['E1'], missing: [], blocked: false },
        {
          needId: 'currentBusinessState',
          state: 'unchecked',
          evidenceIds: [],
          missing: ['receipt'],
          blocked: true,
        },
      ],
    })
  })
  await start()
  async function verifyTask(title: string, task: ContextAssessment['task']) {
    await choose('任务类型', title)
    expect(text(record.text).query()).toBeNull()
    await run.click()
    await expect.element(text(record.text)).toBeVisible()
    expect(calls.at(-1)?.input).toEqual({ version: 2, task, query, generate: false })
  }
  await verifyTask('多跳判断', 'multiHop')
  await verifyTask('全局总结', 'summary')
  await verifyTask('穷尽枚举', 'enumerate')
  await verifyTask('原因诊断', 'diagnose')
  await verifyTask('导出条件核验', 'explainExport')
  await verifyTask('长任务恢复', 'resume')
  await expect.element(text('业务前置条件尚未核验。')).toBeVisible()
  await expect.element(text('请向业务服务确认当前状态和执行条件。')).toBeVisible()
  await expect.element(page.getByRole('status').getByText('后续步骤已阻断')).toBeVisible()
  revoke()
  await expect.element(text(record.text)).not.toBeInTheDocument()
  expect(launch.query()).toBeNull()
})

test('识别证据需复核，不显示为已采信摘录，复读失败后不保留旧引用', async () => {
  const item: ContextEvidence = {
    ...record,
    source: 'document',
    reviewRequired: true,
    locations: [
      {
        label: '报销扫描件',
        kind: 'page',
        range: { first: 1, last: 1, fromByte: 0, toByte: 30 },
        source: {
          format: 'pdf',
          reviewRequired: true,
          regions: [
            {
              kind: 'page',
              firstLine: 1,
              lastLine: 1,
              page: 5,
              box: [0, 0, 1, 1],
              method: 'ocr',
              confidence: 0.51,
            },
          ],
        },
      },
    ],
  }
  let reads = 0
  const { checkPrivacy } = mount(['context:read'], ({ action }) => {
    if (action === 'assess') {
      return response({
        evidence: [{ id: 'E1', item }],
        status: 'partial',
        gaps: ['review'],
        blocked: true,
        extracts: [],
      })
    }
    return ++reads === 1
      ? item
      : Response.json(
          { json: { defined: true, code: 'FORBIDDEN', message: '无权访问' } },
          { status: 403 },
        )
  })
  await start()
  await run.click()
  await expect.element(text('部分资料需要核对原件。')).toBeVisible()
  expect(text(record.text).query()).toBeNull()
  await button('复读原文 · E1').click()
  await expect.element(detail.getByText(/第 5 页.*51%/)).toBeVisible()
  await expect.element(detail.getByText(/UTF-8 字节范围/)).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await button('复读原文 · E1').click()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  expect(text('报销扫描件').query()).toBeNull()
  checkPrivacy()
})

test('同一任务复查时拒绝代次变化的结果，达到复核期限后不再次发送请求', async () => {
  let attempt = 0
  const { calls } = mount(['context:read'], () => {
    attempt++
    return response({
      generation: attempt === 1 ? 'g1' : 'g2',
      ...(attempt === 3 && { recheckAt: new Date(Date.now() + 800).toISOString() }),
    })
  })
  await start()
  await run.click()
  await expect.element(text(record.text)).toBeVisible()
  await button('复查版本与权限').click()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  expect(text(record.text).query()).toBeNull()
  await run.click()
  await expect.element(text(record.text)).toBeVisible()
  await expect.element(text(record.text)).not.toBeInTheDocument()
  expect(calls.map(({ input }) => input.generate)).toEqual([false, false, false])
})

test('付费摘录完成时资料失效，只展示已发生的用量，不暴露原始内容或重发请求', async () => {
  const { calls, checkPrivacy } = mount(['context:read'], () => {
    const meter = response().meter
    meter.costCny = '0.00320001'
    meter.calls = [
      {
        model: 'deepseek-flash',
        purpose: 'generate',
        input: 121,
        cached: 5,
        output: 20,
        costCny: meter.costCny,
        elapsedMs: 200,
      },
    ]
    return response({ status: 'stale', blocked: true, gaps: ['sourceChanged'], meter })
  })
  await start()
  await paid.click()
  const consent = page.getByRole('alertdialog')
  await consent.getByLabelText('单次费用上限（元）').fill('0.1')
  await consent.getByRole('button', { name: '同意本次外发并核验' }).click()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  await expect.element(page.getByText(/1 次模型调用 · 0.00320001 元/)).toBeVisible()
  expect(document.body.textContent).not.toContain(record.text)
  expect(document.body.textContent).not.toContain(record.title)
  expect(calls).toHaveLength(1)
  checkPrivacy()
})

test('原文未包含返回摘录时不呈现任何结果，切回快速检索中断在途请求', async () => {
  let aborted = false
  let reads = 0
  const { calls, checkPrivacy } = mount(['context:read'], (_call, signal) => {
    if (++reads === 1) {
      return { ...response(), extracts: [{ evidenceId: 'E1', quote: '不存在的精确原文' }] }
    }
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('停止', 'AbortError'))
      })
    })
  })
  await start()
  await run.click()
  await expect.element(text('本次核验未完成，已清除原结果。')).toBeVisible()
  expect(document.body.textContent).not.toContain('不存在的精确原文')
  expect(document.body.textContent).not.toContain(record.text)
  await run.click()
  await expect.poll(() => calls.length).toBe(2)
  await button('返回快速检索').click()
  await expect.element(launch).toHaveFocus()
  expect(aborted).toBe(true)
  checkPrivacy()
})

const more = button('继续核验下一批')
const second = { ...record, ref: 'opaque:second', title: '华南额度', text: '华南每次 400 元。' }

function batch(cursor: string) {
  return response({
    task: 'enumerate',
    status: 'partial',
    next: 'continueBatch',
    continuation: cursor,
    gaps: ['budget', 'notExhaustive'],
    blocked: true,
    decisions: [
      {
        needId: 'enumeration',
        state: 'partial',
        evidenceIds: ['E1'],
        missing: ['notExhaustive'],
        blocked: true,
      },
    ],
    inventory: { processed: 1, visible: 2, complete: false },
  })
}

async function beginBatch() {
  await start()
  await choose('任务类型', '穷尽枚举')
  await text('检索与交付预算').click()
  await label('候选上限').fill('1')
  await run.click()
  await expect.element(more).toBeVisible()
}

test('续查用原参数和当前代次重新核验累计证据，键盘跳到本轮结果，不叠加旧结果', async () => {
  await page.viewport(340, 640)
  const cursor = crypto.randomUUID()
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  const selection = { column: '区域', duplicates: 'distinct' } as const
  const refreshed = { ...record, text: '华东仅凭有效订单适用。' }
  const { calls, checkPrivacy } = mount(['context:read'], ({ input }) => {
    const request = ContextAssessmentInputSchema.parse(input)
    return request.cursor
      ? response({
          task: 'enumerate',
          inventory: { processed: 2, visible: 2, complete: true },
          enumeration: {
            ...selection,
            denominator: 2,
            matched: 2,
            items: [
              {
                value: '华东',
                locations: [{ evidenceId: 'E1', sheet: '额度表', row: 2, column: 1 }],
              },
              {
                value: '华南',
                locations: [{ evidenceId: 'E2', sheet: '额度表', row: 3, column: 1 }],
              },
            ],
          },
          decisions: [
            {
              needId: 'enumeration',
              state: 'supported',
              evidenceIds: ['E1', 'E2'],
              missing: [],
              blocked: false,
            },
          ],
          evidence: [
            { id: 'E1', item: refreshed },
            { id: 'E2', item: second },
          ],
          extracts: [
            { evidenceId: 'E1', quote: refreshed.text },
            { evidenceId: 'E2', quote: second.text },
          ],
        })
      : batch(cursor)
  })
  await start()
  await choose('任务类型', '穷尽枚举')
  await label('枚举列').fill(selection.column)
  await text('资料范围与时间').click()
  await label('集合 ID（每行一个，最多 32 个）').fill(ids.join('\n'))
  await label('业务有效时刻（东八区）').fill('2026-06-01T08:00')
  await text('检索与交付预算').click()
  await label('候选上限').fill('1')
  await run.click()
  await expect.element(page.getByText(/已核验 1 \/ 2 条可见资料/)).toBeVisible()
  await expect.element(text(record.text)).toBeVisible()
  expect(document.body.textContent).not.toContain(cursor)
  fits()
  more.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText(/已核验 2 \/ 2 条可见资料/)).toBeVisible()
  await expect.element(page.getByRole('heading', { name: '已找到依据' })).toHaveFocus()
  await expect.element(button('复读 E1 · 额度表 · 第 2 行第 1 列')).toBeVisible()
  await expect.element(button('复读 E2 · 额度表 · 第 3 行第 1 列')).toBeVisible()
  await expect.element(text(refreshed.text)).toBeVisible()
  await expect.element(text(second.text)).toBeVisible()
  expect(text(record.text).query()).toBeNull()
  expect(more.query()).toBeNull()
  const request = {
    version: 2,
    query,
    task: 'enumerate',
    selection,
    generate: false,
    budget: { candidates: 1 },
    collectionIds: ids,
    asOf: { validAt: '2026-06-01T08:00:00+08:00' },
  }
  expect(calls.map((item) => item.input)).toEqual([
    request,
    { ...request, cursor, previousGeneration: 'g1' },
  ])
  checkPrivacy()
  fits()
})

test('续查权限拒绝、网关超时、代次变化均立即清空，重启和修改候选预算不复用游标', async () => {
  const cursor = crypto.randomUUID()
  let attempt = 0
  const { calls, checkPrivacy } = mount(['context:read'], ({ input }) => {
    if (!input.cursor) {
      return batch(cursor)
    }
    attempt++
    if (attempt > 2) {
      return { ...batch(cursor), generation: 'g2' }
    }
    const blocked = attempt === 1
    return Response.json(
      {
        json: {
          defined: true,
          code: blocked ? 'FORBIDDEN' : 'GATEWAY_TIMEOUT',
          message: '无法读取本批资料',
        },
      },
      { status: blocked ? 403 : 504 },
    )
  })
  await beginBatch()
  async function retry() {
    await more.click()
    await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
    expect(text(record.text).query()).toBeNull()
    expect(more.query()).toBeNull()
    await run.click()
    await expect.element(more).toBeVisible()
  }
  await retry()
  await retry()
  await retry()
  await label('候选上限').fill('2')
  expect(more.query()).toBeNull()
  expect(text(record.text).query()).toBeNull()
  expect(calls.map(({ input }) => input.cursor)).toEqual([
    undefined,
    cursor,
    undefined,
    cursor,
    undefined,
    cursor,
    undefined,
  ])
  checkPrivacy()
})

test('在途续查遇到本地撤权立即中止，晚到的跨代次数据不得展示', async () => {
  let aborted = false
  const { revoke, calls } = mount(['context:read'], ({ input }, signal) => {
    if (!input.cursor) {
      return batch(crypto.randomUUID())
    }
    return new Promise((resolve) => {
      signal!.addEventListener('abort', () => {
        aborted = true
        resolve(batch(crypto.randomUUID()))
      })
    })
  })
  await beginBatch()
  await more.click()
  await expect.poll(() => calls.length).toBe(2)
  expect(text(record.text).query()).toBeNull()
  revoke()
  await expect.poll(() => aborted).toBe(true)
  expect(text(record.text).query()).toBeNull()
  expect(launch.query()).toBeNull()
})

test('缺少游标或缺少续查指示的响应不呈现证据，不提供续查操作', async () => {
  const { calls } = mount(['context:read'], () =>
    calls.length === 1
      ? { ...response(), next: 'continueBatch' }
      : { ...response(), continuation: crypto.randomUUID() },
  )
  await start()
  async function reject() {
    await run.click()
    await expect.element(text('本次核验未完成，已清除原结果。')).toBeVisible()
    expect(more.query()).toBeNull()
    expect(text(record.text).query()).toBeNull()
  }
  await reject()
  await label('原始问题').fill('新任务')
  await reject()
  expect(calls).toHaveLength(2)
})

test('未结费用和已结算金额分别按原精度展示，无调用明细的失效结果也保留费用预留', async () => {
  let attempt = 0
  mount(['context:read'], () => {
    attempt++
    const meter = { ...response().meter, costCny: '0.00003200', outstandingCny: '0.01234000' }
    if (attempt === 1) {
      return response({ meter })
    }
    return response({ status: 'stale', blocked: true, gaps: ['sourceChanged'], meter })
  })
  await start()
  await run.click()
  await expect.element(page.getByText(/另有 0.01234000 元费用预留尚未结算/)).toBeVisible()
  await expect.element(page.getByText(/模型调用 · 0.00003200 元/)).toBeVisible()
  expect(more.query()).toBeNull()
  await run.click()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  await expect.element(page.getByText(/另有 0.01234000 元费用预留尚未结算/)).toBeVisible()
  expect(text(record.text).query()).toBeNull()
})

test('续查无任何网络响应时按时限中止，不遗留旧证据、不自动重新发送', async () => {
  let timedOut = false
  const { calls } = mount(['context:read'], ({ input }, signal) => {
    if (!input.cursor) {
      return batch(crypto.randomUUID())
    }
    return new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => {
        timedOut = signal!.reason.name === 'TimeoutError'
        reject(signal!.reason)
      })
    })
  })
  await start()
  await choose('任务类型', '穷尽枚举')
  await text('检索与交付预算').click()
  await label('候选上限').fill('1')
  await label('时限（毫秒）').fill('50')
  await run.click()
  await more.click()
  await expect.poll(() => calls.length).toBe(2)
  expect(text(record.text).query()).toBeNull()
  await expect.poll(() => timedOut, { timeout: 8000 }).toBe(true)
  await expect.element(page.getByRole('alert')).toHaveTextContent('上游服务响应超时')
  await expect.element(run).toBeEnabled()
  expect(text(record.text).query()).toBeNull()
  expect(calls).toHaveLength(2)
})

const warning = '未收到完整的费用回执。本次外发可能已计费，系统不会自动重试，请先核对用量。'
const cloud = button('使用云检索')

test('云检索按次确认原问、精排和摘录，复查不复用授权或限额', async () => {
  await page.viewport(340, 640)
  const { calls, checkPrivacy } = mount(['context:read'], ({ input }) => {
    ContextAssessmentInputSchema.parse(input)
    return response()
  })
  await start()
  cloud.element().focus()
  await userEvent.keyboard('{Enter}')
  const consent = page.getByRole('alertdialog')
  const amount = consent.getByLabelText('单次费用上限（元）')
  const approve = consent.getByRole('button', { name: '同意本次外发并核验' })
  const rerank = consent.getByRole('checkbox', { name: /Qwen3-Reranker-8B/ })
  const generate = consent.getByRole('checkbox', { name: '使用 DeepSeek 摘录' })
  await expect.element(consent.getByText(/硅基流动.*Qwen3-Embedding-8B.*1024.*共用/)).toBeVisible()
  await expect.element(rerank).not.toBeChecked()
  await expect.element(generate).not.toBeChecked()
  await amount.fill('0')
  await expect.element(approve).toBeDisabled()
  await amount.fill('0.01234567')
  expect(calls).toHaveLength(0)
  await approve.click()
  await expect.element(text(record.text)).toBeVisible()
  await button('复查版本与权限').click()
  await expect.poll(() => calls.length).toBe(2)
  await cloud.click()
  await expect.element(amount).toHaveValue('')
  await rerank.click()
  await generate.click()
  await expect.element(consent.getByText(/仅本次允许将任务类型/)).toBeVisible()
  await amount.fill('1')
  expect(consent.element().scrollWidth).toBeLessThanOrEqual(consent.element().clientWidth + 1)
  await approve.click()
  await expect.poll(() => calls.length).toBe(3)
  await cloud.click()
  await expect.element(rerank).not.toBeChecked()
  await expect.element(generate).not.toBeChecked()
  await userEvent.keyboard('{Escape}')
  const base = { version: 2, task: 'lookup', query, generate: false }
  expect(calls.map(({ input }) => input)).toEqual([
    { ...base, cloudRetrieval: 'qwen', budget: { maxCostCny: '0.01234567' } },
    { ...base, previousGeneration: 'g1' },
    { ...base, cloudRetrieval: 'qwen-rerank', generate: true, budget: { maxCostCny: '1' } },
  ])
  await choose('任务类型', '全局总结')
  await expect.element(cloud).toBeDisabled()
  await expect.element(paid).toBeEnabled()
  fits()
  checkPrivacy()
})

test('云检索单独外发也要核账，过期只保留用量，追溯不可外发检索', async () => {
  let attempt = 0
  const { calls } = mount(['context:read'], () =>
    ++attempt === 1
      ? Response.json(
          { json: { defined: true, code: 'DATA_SCOPE_DENIED', message: '请求失败' } },
          { status: 403 },
        )
      : response({
          recheckAt: new Date(Date.now() - 1000).toISOString(),
          meter: { ...response().meter, outstandingCny: '0.01000000' },
        }),
  )
  await start()
  async function approveCloud() {
    await cloud.click()
    const consent = page.getByRole('alertdialog')
    await consent.getByLabelText('单次费用上限（元）').fill('1')
    await consent.getByRole('button', { name: '同意本次外发并核验' }).click()
  }
  await approveCloud()
  await expect.element(text(warning)).toBeVisible()
  await button('关闭').click()
  await approveCloud()
  await expect.element(page.getByText(/另有 0.01000000 元/)).toBeVisible()
  expect(text(record.text).query()).toBeNull()
  await text('资料范围与时间').click()
  await label('业务有效时刻（东八区）').fill('2026-01-01T00:00')
  await expect.element(cloud).toBeDisabled()
  expect(calls).toHaveLength(2)
})

async function approveOnce() {
  await paid.click()
  const consent = page.getByRole('alertdialog')
  await consent.getByLabelText('单次费用上限（元）').fill('0.1')
  await consent.getByRole('button', { name: '同意本次外发并核验' }).click()
}

function hideAndReturn() {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
  } finally {
    hidden.mockRestore()
    document.dispatchEvent(new Event('visibilitychange'))
  }
}

test.each(['切到后台', '返回快速检索'])(
  '确认外发后%s，中止在途请求、忽略晚到的正文并保留待核账提示',
  async (step) => {
    await page.viewport(340, 640)
    let aborted = false
    const { calls, checkPrivacy } = mount(['context:read'], ({ input }, signal) => {
      if (!input.generate) {
        return response()
      }
      return new Promise((resolve) => {
        signal!.addEventListener('abort', () => {
          aborted = true
          resolve(response())
        })
      })
    })
    await start()
    await run.click()
    await expect.element(text(record.text)).toBeVisible()
    await text('检索与交付预算').click()
    await approveOnce()
    await expect.poll(() => calls.length).toBe(2)
    if (step === '切到后台') {
      hideAndReturn()
    } else {
      await button(step).click()
    }
    await expect.poll(() => aborted).toBe(true)
    await expect.element(step === '切到后台' ? run : launch).toBeEnabled()
    expect(document.body.textContent).not.toContain(record.text)
    expect(document.body.textContent).not.toContain(record.title)
    expect(page.getByText(/模型调用 · 0 元/).query()).toBeNull()
    await expect.element(text(warning)).toBeVisible()
    await expect
      .poll(() => text(warning).element().getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(0)
    expect(text(warning).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      window.innerHeight,
    )
    fits()
    if (step === '切到后台') {
      await button('返回快速检索').click()
    }
    await expect.element(launch).toHaveFocus()
    await expect.element(text(warning)).toBeVisible()
    await button('关闭').click()
    await expect.element(text(warning)).not.toBeInTheDocument()
    expect(calls.map(({ input }) => input.generate)).toEqual([false, true])
    checkPrivacy()
  },
)

test.each(['关闭通知', '切换账号'])(
  '外发在途被撤权卸载，只有通用核账提示，%s后移除通知',
  async (step) => {
    const notify = vi.spyOn(toast, 'warning')
    onTestFinished(() => {
      notify.mockRestore()
    })
    let aborted = false
    const { calls, revoke, checkPrivacy } = mount(
      ['context:read'],
      (_call, signal) =>
        new Promise((resolve) => {
          signal!.addEventListener('abort', () => {
            aborted = true
            resolve(response())
          })
        }),
      undefined,
      <Toaster toastOptions={{ closeButtonAriaLabel: '关闭核账通知' }} />,
    )
    const { auth } = useAuthStore.getState()
    await start()
    await approveOnce()
    await expect.poll(() => calls.length).toBe(1)
    revoke()
    await expect.poll(() => aborted).toBe(true)
    await expect.element(text(warning)).toBeVisible()
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      duration: Infinity,
      closeButton: true,
      onDismiss: expect.any(Function),
    })
    expect(document.body.textContent).not.toContain(query)
    expect(document.body.textContent).not.toContain(record.text)
    expect(launch.query()).toBeNull()
    const close = button('关闭核账通知')
    if (step === '关闭通知') {
      await close.click()
    }
    useAuthStore.setState({ auth: { ...auth, user: { ...auth.user!, id: crypto.randomUUID() } } })
    await expect.element(label('原始问题')).toHaveValue('')
    expect(document.body.textContent).not.toContain(warning)
    await expect.element(close).not.toBeInTheDocument()
    // Sonner 在程序移除和用户手动关闭时都会触发 onDismiss，只有后者代表确认。
    useAuthStore.setState({ auth })
    await expect.element(label('原始问题')).toHaveValue('')
    await expect.poll(() => !!text(warning).query()).toBe(step === '切换账号')
    if (step === '切换账号') {
      await button('关闭').click()
    }
    await expect.element(text(warning)).not.toBeInTheDocument()
    expect(calls).toHaveLength(1)
    checkPrivacy()
  },
)

test('无外发的在途核验切到后台只报失效，复读中的正文和抽屉同时清除', async () => {
  let first = true
  const { calls, checkPrivacy } = mount(['context:read'], ({ action }, signal) => {
    if (first) {
      first = false
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason))
      })
    }
    return action === 'assess' ? response() : record
  })
  await start()
  await run.click()
  await expect.poll(() => calls.length).toBe(1)
  hideAndReturn()
  await expect.element(page.getByText(/已清除原结果/)).toBeVisible()
  expect(text(warning).query()).toBeNull()
  await run.click()
  await button('复读原文 · E1').click()
  await expect.element(detail.getByText(record.text)).toBeVisible()
  hideAndReturn()
  await expect.element(detail).not.toBeInTheDocument()
  expect(document.body.textContent).not.toContain(record.text)
  expect(text(warning).query()).toBeNull()
  expect(calls.map(({ action }) => action)).toEqual(['assess', 'assess', 'readEvidence'])
  checkPrivacy()
})

test('已收到费用回执后切到后台，仅保留用量，不能误报未收到回执', async () => {
  const meter = { ...response().meter, outstandingCny: '0.01320000' }
  const { calls, checkPrivacy } = mount(['context:read'], () => response({ meter }))
  await start()
  await approveOnce()
  await expect.element(text(record.text)).toBeVisible()
  hideAndReturn()
  await expect.element(text(record.text)).not.toBeInTheDocument()
  await expect.element(page.getByText(/另有 0.01320000 元费用预留尚未结算/)).toBeVisible()
  expect(text(warning).query()).toBeNull()
  expect(calls).toHaveLength(1)
  checkPrivacy()
})

test.each([
  ['截断', 200, '', undefined, warning],
  ['异常', 500, 'INTERNAL_SERVER_ERROR', undefined, warning],
  ['处理失败', 422, 'UNPROCESSABLE_ENTITY', undefined, warning],
  ['权限阶段不明', 403, 'FORBIDDEN', undefined, warning],
  ['最终核权拒绝', 403, 'DATA_SCOPE_DENIED', undefined, warning],
  ['已发模型', 403, 'DATA_SCOPE_DENIED', true, warning],
  ['非布尔标记', 403, 'FORBIDDEN', 'false', warning],
  ['状态不符', 500, 'FORBIDDEN', false, warning],
  ['明确预检拒绝', 403, 'FORBIDDEN', false, '本次核验未完成，已清除原结果。'],
  ['明确预检范围拒绝', 403, 'DATA_SCOPE_DENIED', false, '本次核验未完成，已清除原结果。'],
] as const)(
  '外发后服务响应%s，区分回执不确定与明确拒绝',
  async (_label, status, code, modelDispatched, notice) => {
    const { calls, checkPrivacy } = mount(['context:read'], () => {
      if (status === 200) {
        return new Response('{"json":', { status, headers: { 'Content-Type': 'application/json' } })
      }
      const data = { params: { modelDispatched } }
      return Response.json({ json: { defined: true, code, message: '请求失败', data } }, { status })
    })
    await start()
    await approveOnce()
    await expect.element(page.getByRole('alert')).toBeVisible()
    expect(page.getByRole('alert').element().textContent).toBe(notice)
    expect(!!text(warning).query()).toBe(notice === warning)
    expect(document.body.textContent).not.toContain(record.text)
    expect(page.getByText(/模型调用 · 0 元/).query()).toBeNull()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.input.generate).toBe(true)
    checkPrivacy()
  },
)

test('外发时隐藏并在后台同账号重挂载，迟到回执不能恢复正文或撤销核账提醒', async () => {
  await page.viewport(340, 640)
  const pending = Promise.withResolvers<ContextAssessment>()
  let inFlight: AbortSignal | null | undefined
  const { calls, checkPrivacy } = mount(['context:read'], (_call, signal) => {
    inFlight = signal
    return pending.promise
  })
  const { auth } = useAuthStore.getState()
  await start()
  await approveOnce()
  await expect.poll(() => !!inFlight).toBe(true)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await expect.poll(() => inFlight?.aborted).toBe(true)
    await expect.element(text(warning)).toBeVisible()
    useAuthStore.setState({
      auth: { ...auth, user: { ...auth.user!, departmentId: crypto.randomUUID() } },
    })
    await expect.element(label('原始问题')).toHaveValue('')
  } finally {
    hidden.mockRestore()
    document.dispatchEvent(new Event('visibilitychange'))
    pending.resolve(response())
  }
  await expect.element(text(warning)).toBeVisible()
  expect(document.body.textContent).not.toContain(record.text)
  fits()
  button('关闭').element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(text(warning)).not.toBeInTheDocument()
  useAuthStore.setState({ auth })
  await expect.element(label('原始问题')).toHaveValue('')
  expect(document.body.textContent).not.toContain(record.text)
  expect(text(warning).query()).toBeNull()
  expect(calls).toHaveLength(1)
  checkPrivacy()
})

test.each(['先隐藏再撤权', '直接切换账号', '未拿到回执后切换账号'])(
  '%s，仅原账号重挂载时可见核账提醒，显式关闭后不再出现',
  async (step) => {
    await page.viewport(340, 640)
    const notify = vi.spyOn(toast, 'warning').mockReturnValue('notice')
    onTestFinished(() => {
      notify.mockRestore()
    })
    const { calls, revoke, checkPrivacy } = mount(['context:read'], (_call, signal) => {
      if (step === '未拿到回执后切换账号') {
        return { ...response(), meter: undefined }
      }
      return new Promise((resolve) => {
        signal!.addEventListener('abort', () => resolve(response()))
      })
    })
    const { auth } = useAuthStore.getState()
    const other = { ...auth, user: { ...auth.user!, id: crypto.randomUUID() } }
    await start()
    await approveOnce()
    await expect.poll(() => calls.length).toBe(1)
    if (step === '先隐藏再撤权') {
      hideAndReturn()
    }
    await expect.poll(() => !!text(warning).query()).toBe(step !== '直接切换账号')
    if (step === '先隐藏再撤权') {
      revoke()
    }
    await expect.poll(() => !!label('原始问题').query()).toBe(step !== '先隐藏再撤权')
    useAuthStore.setState({ auth: other })
    await expect.element(label('原始问题')).toHaveValue('')
    expect(text(warning).query()).toBeNull()
    expect(notify).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain(record.text)
    expect(document.body.textContent).not.toContain(query)
    useAuthStore.setState({ auth })
    await expect.element(text(warning)).toBeVisible()
    expect(document.body.textContent).not.toContain(record.text)
    expect(document.body.textContent).not.toContain(query)
    fits()
    button('关闭').element().focus()
    await userEvent.keyboard('{Enter}')
    await expect.element(text(warning)).not.toBeInTheDocument()
    revoke()
    await expect.element(label('原始问题')).not.toBeInTheDocument()
    useAuthStore.setState({ auth })
    await expect.element(label('原始问题')).toHaveValue('')
    expect(text(warning).query()).toBeNull()
    expect(calls).toHaveLength(1)
    checkPrivacy()
  },
)

test('已确认外发后连接悬挂至超时，保留核账提示且不自动再付费', async () => {
  let timedOut = false
  const { calls } = mount(
    ['context:read'],
    (_call, signal) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => {
          timedOut = signal!.reason.name === 'TimeoutError'
          reject(signal!.reason)
        })
      }),
  )
  await start()
  await text('检索与交付预算').click()
  await label('时限（毫秒）').fill('50')
  await approveOnce()
  await expect.poll(() => timedOut, { timeout: 8000 }).toBe(true)
  await expect.element(text(warning)).toBeVisible()
  await expect.element(run).toBeEnabled()
  expect(calls).toHaveLength(1)
  expect(calls[0]?.input.generate).toBe(true)
})

test('已确认外发后网络中断，提示待核账，既不重发也不把费用当作零', async () => {
  const { calls, checkPrivacy } = mount(['context:read'], () => {
    throw new TypeError('连接中断')
  })
  await start()
  await approveOnce()
  await expect.element(page.getByRole('alert')).toHaveTextContent(warning)
  expect(page.getByText(/模型调用 · 0 元/).query()).toBeNull()
  expect(more.query()).toBeNull()
  expect(calls).toHaveLength(1)
  expect(calls[0]?.input.generate).toBe(true)
  checkPrivacy()
})

test.each(['离开页面', '展示超过三十秒'])(
  '对话清点须手动重核原代次，%s清空明细，不外发也不自动重试',
  async (expiry) => {
    const request = {
      version: 2,
      task: 'summary',
      query: '总结全部可见资料',
      previousGeneration: 'g1',
    }
    const inventory = { visible: 1, processed: 1, complete: true }
    const { calls, checkPrivacy } = mount(
      ['context:read'],
      () => response({ task: 'summary', inventory }),
      <DocumentAnswer result={{ review: request, inventory, sources: [] }} />,
    )
    const buttonRead = button('复查版本与权限')
    await expect.element(buttonRead).toBeVisible()
    expect(calls).toHaveLength(0)
    if (expiry === '展示超过三十秒') {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      onTestFinished(() => {
        vi.useRealTimers()
      })
    }
    await buttonRead.click()
    await expect.element(text(record.text)).toBeVisible()
    if (expiry === '展示超过三十秒') {
      await vi.advanceTimersByTimeAsync(30001)
      vi.useRealTimers()
    } else {
      window.dispatchEvent(new Event('pagehide'))
    }
    await expect.element(text(record.text)).not.toBeInTheDocument()
    await expect.element(text('已核验 1 / 1 条可见资料')).not.toBeInTheDocument()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ action: 'assess', input: { ...request, generate: false } })
    expect(calls[0]?.input).not.toHaveProperty('cloudRetrieval')
    checkPrivacy()
  },
)
