import '@/styles/index.css'

import { expect, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { ContextEntry, ContextTraceOutput } from '@verluma/contract'

import { mount } from './assessment-browser.fixture'
import { Comparison } from './comparison'

const query = page.getByLabelText('检索问题')
const submit = page.getByRole('button', { name: '开始对比' })
const textA = '原始条款，仅供测试'
const textB = '条款摘录，仅供测试'
const permissions = ['context:read', 'context:write'] as const

function result(expiry?: string): ContextTraceOutput {
  const revision = crypto.randomUUID()
  const entry: ContextEntry = {
    id: 'same',
    basis: { kind: 'document' },
    text: textA,
    citations: [
      {
        revision,
        ref: 'internal',
        location: '制度条款',
        precision: 'exact',
        anchor: {
          kind: 'span',
          headingPath: [],
          startLine: 1,
          endLine: 1,
          startOffset: 0,
          endOffset: 20,
        },
      },
    ],
  }
  const view: ContextTraceOutput['view'] = {
    version: 1,
    runId: crypto.randomUUID(),
    degraded: false,
    entries: [entry],
    coverage: [{ needId: 'document', result: { status: 'supported', entryIds: ['same'] } }],
  }
  const manifest: ContextTraceOutput['manifest'] = {
    version: 1,
    backend: 'postgres-v2',
    segment: 'icu-v2',
    reranker: 'none',
    assembly: 'ranked',
    meter: 'utf8-v1',
    bytes: 640,
    stages: [{ stage: 'compile', elapsedMs: 2, status: 'ok' }],
    retried: false,
    decisions: [{ position: 1, delivered: 1, level: 'full' }],
  }
  return {
    view,
    manifest,
    replayed: false,
    comparison: {
      view: {
        ...view,
        runId: crypto.randomUUID(),
        entries: [{ ...entry, text: textB, basis: { kind: 'document', validTo: expiry } }],
      },
      manifest: {
        ...manifest,
        bytes: 500,
        assembly: 'layered',
        decisions: [{ position: 1, delivered: 1, level: 'summary' }],
      },
    },
  }
}

test('只检索一次，并列显示同一依据的不同摘录，展开链路不回放，修改配置清空', async () => {
  const onRun = vi.fn<() => void>()
  const { calls, checkPrivacy } = mount(
    [...permissions],
    () => result(),
    <Comparison onRun={onRun} />,
  )
  await query.fill('  报销制度  ')
  await submit.click()
  await expect.element(page.getByText('共同交付 1 条 · 仅 A 0 条 · 仅 B 0 条')).toBeVisible()
  await expect.element(page.getByText(textA)).toBeVisible()
  await expect.element(page.getByText(textB)).toBeVisible()
  expect(page.getByText('摘录不同').all()).toHaveLength(2)
  expect(onRun).toHaveBeenCalledTimes(1)
  await page.getByText('查看检索链路和候选排名').first().click()
  await expect.element(page.getByText('阶段耗时').first()).toBeVisible()
  expect(calls).toEqual([
    {
      action: 'trace',
      input: {
        request: { query: '报销制度', version: 1, task: 'lookup', maxInputTokens: 32768 },
        compare: { left: 'ranked', right: 'layered', rightBytes: 32768 },
      },
    },
  ])
  await page.viewport(340, 710)
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  await page.getByLabelText('方案 B · 输入预算（字节）').fill('0')
  await expect.element(page.getByText(textA)).not.toBeInTheDocument()
  await expect.element(submit).toBeDisabled()
  await page.getByLabelText('方案 B · 输入预算（字节）').fill('32768')
  await page.getByLabelText('方案 B · 组装方式').click()
  await page.getByRole('option', { name: '按排名填充' }).click()
  await expect.element(submit).toBeDisabled()
  await page.getByLabelText('方案 B · 输入预算（字节）').fill('8192')
  await expect.element(submit).toBeEnabled()
  checkPrivacy()
})

test('不展示已过期、缺少第二组或中断请求的单侧结果', async () => {
  let attempt = 0
  const { calls, revoke } = mount(
    [...permissions],
    () => {
      attempt++
      if (attempt === 1) {
        return result('2020-01-01T00:00:00Z')
      }
      if (attempt === 2) {
        return { ...result(), comparison: undefined }
      }
      return result()
    },
    <Comparison />,
  )
  await query.fill('报销')
  await submit.click()
  await expect.element(page.getByText(/已清除检索结果/)).toBeVisible()
  expect(page.getByText(textA).query()).toBeNull()
  await submit.click()
  await expect.element(page.getByText(/已清除两组结果/)).toBeVisible()
  expect(page.getByText(textA).query()).toBeNull()
  await submit.click()
  await expect.element(page.getByText(textA)).toBeVisible()
  window.dispatchEvent(new Event('pagehide'))
  await expect.element(page.getByText(textB)).not.toBeInTheDocument()
  await submit.click()
  await expect.element(page.getByText(textA)).toBeVisible()
  revoke()
  await expect.element(page.getByText(textA)).not.toBeInTheDocument()
  expect(calls).toHaveLength(4)
})

test.each(permissions)('只有 %s 无权对比', async (permission) => {
  const { calls } = mount(
    [permission],
    () => result(),
    <div>
      <span>已挂载</span>
      <Comparison />
    </div>,
  )
  await expect.element(page.getByText('已挂载')).toBeVisible()
  expect(submit.query()).toBeNull()
  expect(calls).toHaveLength(0)
})

test('对比期间撤权中止唯一请求，晚到内容不会进入历史', async () => {
  const onRun = vi.fn<() => void>()
  let aborted = false
  const { calls, revoke, checkPrivacy } = mount(
    [...permissions],
    (_call, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          resolve(result())
        })
      }),
    <Comparison onRun={onRun} />,
  )
  await query.fill('报销')
  await submit.click()
  await expect.poll(() => calls.length).toBe(1)
  revoke()
  await expect.poll(() => aborted).toBe(true)
  expect(page.getByText(textA).query()).toBeNull()
  expect(onRun).not.toHaveBeenCalled()
  checkPrivacy()
})
