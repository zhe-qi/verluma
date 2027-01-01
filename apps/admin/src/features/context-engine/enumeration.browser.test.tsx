import '@/styles/index.css'

import { expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import {
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  type ContextAssessmentInput,
  type ContextEvidence,
} from '@verluma/contract'

import { mount } from './assessment-browser.fixture'

const query = '列出所有符合条件的编号'
const ids = ['001', '001', '001', '001', '002', '003', '004', '005', '006', '007', '008', '009']
const lines = ['编号,区域', ...ids.map((id) => id + ',北区')]
const sheet = '登记表' + 'abc'.repeat(30)
const source: ContextEvidence = {
  ref: 'opaque:monthly',
  documentKey: 'monthly',
  revision: 'v1',
  source: 'document',
  title: '登记表',
  precision: 'exact',
  reviewRequired: false,
  text: lines.join('\n'),
  locations: [
    {
      kind: 'cells',
      label: '登记表',
      range: {
        first: 1,
        last: lines.length,
        fromByte: 0,
        toByte: new TextEncoder().encode(lines.join('\n')).byteLength,
      },
      source: {
        format: 'csv',
        reviewRequired: false,
        regions: lines.map((_, i) => ({
          kind: 'cells',
          role: 'table',
          firstLine: i + 1,
          lastLine: i + 1,
          sheet,
          startRow: i + 1,
          endRow: i + 1,
          startColumn: 1,
          endColumn: 2,
        })),
      },
    },
  ],
}

function response(selection: NonNullable<ContextAssessmentInput['selection']>) {
  const hits = selection.filter && selection.filter.equals !== '北区' ? [] : ids
  const rows = hits.map((value, i) => ({
    value,
    locations: [{ evidenceId: 'E1', sheet, row: i + 2, column: 1 }],
  }))
  const items =
    selection.duplicates === 'rows'
      ? rows
      : [...new Set(hits)].map((value) => ({
          value,
          locations: rows.filter((v) => v.value === value).flatMap((v) => v.locations),
        }))
  return ContextAssessmentSchema.parse({
    version: 2,
    task: 'enumerate',
    runId: crypto.randomUUID(),
    status: 'evidence',
    generation: 'g1',
    validAt: '2026-11-01T00:00:00Z',
    knownAt: '2026-11-02T00:00:00Z',
    rules: 'v1',
    inventory: { visible: 1, processed: 1, complete: true },
    evidence: [{ id: 'E1', item: source }],
    decisions: [
      {
        needId: 'enumeration',
        state: 'supported',
        evidenceIds: ['E1'],
        blocked: false,
        missing: [],
      },
    ],
    gaps: [],
    blocked: false,
    next: 'stop',
    extracts: [{ evidenceId: 'E1', quote: source.text }],
    enumeration: { ...selection, denominator: ids.length, matched: hits.length, items },
    trace: [],
    meter: {
      bytes: 450,
      inputTokens: 450,
      reservedTokens: 0,
      tokenizer: 'upperBound',
      candidates: 1,
      rounds: 1,
      elapsedMs: 8,
      calls: [],
      costCny: '0',
      fallback: false,
    },
  })
}

const button = (name: string) => page.getByRole('button', { name, exact: true })
const label = (name: string) => page.getByLabelText(name, { exact: true })
const text = (name: string) => page.getByText(name, { exact: true })
const run = button('核验依据')
async function start() {
  await button('按任务核验依据').click()
  await label('原始问题').fill(query)
  await label('任务类型').click()
  await page.getByRole('option', { name: '穷尽枚举' }).click()
}

test('窄屏逐项检查原值与出处，键盘切换重复口径会丢弃旧结果，复读只传原引用', async () => {
  await page.viewport(340, 640)
  const { calls, checkPrivacy } = mount(['context:read'], ({ action, input }) =>
    action === 'readEvidence'
      ? source
      : response(ContextAssessmentInputSchema.parse(input).selection!),
  )
  await start()
  await label('枚举列').fill('编号')
  await label('筛选列（可选）').fill('区域')
  await run.click()
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      '请核对枚举列和筛选条件。列名最多 128 个字符。筛选列和筛选值需成对填写，筛选值最多 512 个字符。',
    )
  expect(calls).toEqual([])
  await label('筛选值（完全相等）').fill('北区')
  await run.click()
  const count = text('共核验 12 行，命中 12 行，列出 9 项')
  await expect.element(count).toBeVisible()
  const selection = {
    column: '编号',
    filter: { column: '区域', equals: '北区' },
    duplicates: 'distinct',
  }
  expect(calls).toEqual([
    {
      action: 'assess',
      input: { version: 2, task: 'enumerate', query, generate: false, selection },
    },
  ])
  await expect.element(text('原文 4 处')).toBeVisible()
  const first = page.getByRole('listitem').filter({ has: text('001') })
  await first.getByRole('button', { name: '显示更多明细' }).click()
  const ref = button('复读 E1 · ' + sheet + ' · 第 5 行第 1 列')
  await expect.element(ref).toBeVisible()
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth)
  ref.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByRole('dialog')).toBeVisible()
  expect(calls[1]).toEqual({ action: 'readEvidence', input: { ref: source.ref } })
  await userEvent.keyboard('{Escape}')
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  const radio = page.getByRole('radio', { name: '合并相同值，保留全部出处' })
  radio.element().focus()
  await userEvent.keyboard('{ArrowRight}')
  await expect.element(page.getByRole('radio', { name: '逐行列出，保留重复值' })).toBeChecked()
  await expect.element(count).not.toBeInTheDocument()
  await run.click()
  await expect.element(text('共核验 12 行，命中 12 行，列出 12 项')).toBeVisible()
  expect(calls[2]?.input.selection).toEqual({ ...selection, duplicates: 'rows' })
  expect(text('001').elements()).toHaveLength(4)
  expect(text('009').query()).toBeNull()
  await button('显示更多明细').click()
  await expect.element(text('009')).toBeVisible()
  expect(document.body.textContent).not.toContain(source.ref)
  checkPrivacy()
})

test('保留筛选原文与零命中的总分母，错误定位不显示为已核验', async () => {
  const { calls } = mount(['context:read'], ({ input }) => {
    const result = response(ContextAssessmentInputSchema.parse(input).selection!)
    for (const item of result.enumeration!.items) {
      item.locations[0]!.evidenceId = 'E2'
    }
    return result
  })
  await start()
  await label('枚举列').fill('编号')
  await label('筛选列（可选）').fill('区域')
  await label('筛选值（完全相等）').fill(' 北区')
  await run.click()
  await expect.element(text('共核验 12 行，命中 0 行，列出 0 项')).toBeVisible()
  await expect.element(text('没有符合条件的明细行。')).toBeVisible()
  expect(calls[0]?.input.selection).toMatchObject({ filter: { equals: ' 北区' } })
  await label('筛选值（完全相等）').fill('北区')
  await run.click()
  await expect.element(text('本次核验未完成，已清除原结果。')).toBeVisible()
  expect(text('001').query()).toBeNull()
  expect(document.body.textContent).not.toContain(source.text)
})

test('切换到统计后只发送统计口径，表头和筛选值保留空格、逗号和引号', async () => {
  const { calls } = mount(['context:read'], () => null)
  await start()
  await label('枚举列').fill('编号')
  await label('任务类型').click()
  await page.getByRole('option', { name: '统计计算' }).click()
  await label('统计列').fill(' 金额（元） ')
  await label('单位').fill('元')
  await label('筛选列（可选）').fill('区域 ')
  await label('筛选值（完全相等）').fill(' 北,区 "甲" ')
  await run.click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.input).toEqual({
    version: 2,
    query,
    task: 'statistics',
    generate: false,
    measure: {
      operation: 'sum',
      column: ' 金额（元） ',
      unit: '元',
      scale: 2,
      filter: { column: '区域 ', equals: ' 北,区 "甲" ' },
    },
  })
})
