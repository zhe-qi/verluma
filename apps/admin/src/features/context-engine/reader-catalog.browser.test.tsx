import '@/styles/index.css'

import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import type { ContextEvidence, ContextReaderCatalog } from '@verluma/contract'

import { mount } from './assessment-browser.fixture'
import { DocumentAnswer, documentLocators } from './document-answer'

const cursor = crypto.randomUUID()
const nextCursor = crypto.randomUUID()
const card = { catalog: cursor, empty: false }
const item = {
  ref: 'first-reference',
  title: '报销手册',
  category: '文本',
  revision: crypto.randomUUID(),
} as const
const first: ContextReaderCatalog = {
  cursor,
  nextCursor,
  items: [
    item,
    {
      ...item,
      title: '清单' + 'A'.repeat(120),
      category: '表格',
      ref: 'table',
      revision: crypto.randomUUID(),
    },
  ],
}
const next: ContextReaderCatalog = {
  cursor: nextCursor,
  items: [{ ...item, ref: 'last', revision: crypto.randomUUID(), title: '操作说明' }],
}
const evidence: ContextEvidence = {
  ref: item.ref,
  revision: item.revision,
  title: item.title,
  text: '本手册适用于总部。',
  locations: [{ label: '引言 · 第 1 行', kind: 'text' }],
  precision: 'exact',
  reviewRequired: false,
  source: 'document',
}
const content = <DocumentAnswer result={card} />
const button = (name: string | RegExp) => page.getByRole('button', { name })
const open = button(/报销手册.*开头讲了什么/)
const unavailable = page.getByText(/暂时无法核对这页资料/)
const preview = page.getByText(evidence.text, { exact: true })

test('读者目录只接收受控凭据和空页标记，不能夹带正文或混入其他引用', () => {
  expect(documentLocators(card)).toEqual(card)
  for (const invalid of [
    { catalog: cursor },
    { ...card, catalog: item.title },
    { ...card, items: [item] },
    { ...card, sources: [] },
  ]) {
    expect(documentLocators(invalid)).toBeNull()
  }
})

test.each(['空页', '仅管理权限'])('%s不发起复读，也不重复助手正文提示', async (reason) => {
  const { calls, checkPrivacy } = mount(
    [reason === '空页' ? 'context:read' : 'context:write'],
    () => first,
    <section aria-label="测试会话">
      <DocumentAnswer result={{ ...card, empty: reason === '空页' }} />
    </section>,
  )
  const host = page.getByRole('region', { name: '测试会话' })
  await expect.element(host).toBeInTheDocument()
  expect(host.element().textContent).toBe('')
  expect(calls).toHaveLength(0)
  checkPrivacy()
})

test('手机端按格式分组，按键展开首个原文片段，翻页只带游标，返回时重新核验', async () => {
  await page.viewport(320, 640)
  const { calls, checkPrivacy, revoke } = mount(
    ['context:read'],
    ({ action, input }) =>
      action === 'readEvidence' ? evidence : input.cursor === cursor ? first : next,
    content,
  )
  await expect.element(open).toBeVisible()
  await expect.element(page.getByText('文本', { exact: true })).toBeVisible()
  await expect.element(page.getByText('表格', { exact: true })).toBeVisible()
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  expect(preview.query()).toBeNull()
  expect(calls).toEqual([{ action: 'readerCatalog', input: { cursor } }])
  open.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(preview).toBeVisible()
  await expect.element(page.getByText(/原文首个片段.*引言/)).toBeVisible()
  expect(document.body.textContent).not.toContain(item.ref)
  expect(document.body.textContent).not.toContain(cursor)
  await button('下一页').click()
  await expect.element(button(/操作说明/)).toBeVisible()
  expect(preview.query()).toBeNull()
  expect(open.query()).toBeNull()
  await expect.element(button('下一页')).toBeDisabled()
  await button('上一页').click()
  await expect.element(open).toBeVisible()
  expect(preview.query()).toBeNull()
  expect(calls.slice(1)).toEqual([
    { action: 'readEvidence', input: { ref: item.ref } },
    { action: 'readerCatalog', input: { cursor: nextCursor } },
    { action: 'readerCatalog', input: { cursor } },
  ])
  revoke()
  await expect.element(open).not.toBeInTheDocument()
  checkPrivacy()
})

test('翻页中止原文复读，晚到的旧响应不能进入新页，离开页面撤下标题', async () => {
  const delayed = Promise.withResolvers<ContextEvidence>()
  let request: AbortSignal | null | undefined
  const { checkPrivacy } = mount(
    ['context:read'],
    ({ action, input }, signal) => {
      if (action === 'readEvidence') {
        request = signal
        return delayed.promise
      }
      return input.cursor === cursor ? first : next
    },
    content,
  )
  await open.click()
  await expect.poll(() => !!request).toBe(true)
  await button('下一页').click()
  await expect.element(button(/操作说明/)).toBeVisible()
  await expect.poll(() => request?.aborted).toBe(true)
  delayed.resolve(evidence)
  await new Promise(requestAnimationFrame)
  expect(preview.query()).toBeNull()
  expect(unavailable.query()).toBeNull()
  window.dispatchEvent(new Event('pagehide'))
  await expect.element(button(/操作说明/)).not.toBeInTheDocument()
  checkPrivacy()
})

test('点击后发现修订不符，整页撤下，不保留旧标题或原文', async () => {
  const { checkPrivacy } = mount(
    ['context:read'],
    ({ action }) =>
      action === 'readerCatalog' ? first : { ...evidence, revision: crypto.randomUUID() },
    content,
  )
  await open.click()
  await expect.element(unavailable).toBeVisible()
  expect(document.body.textContent).not.toContain(item.title)
  expect(preview.query()).toBeNull()
  checkPrivacy()
})

test('每页只有一条轮询链，核验失败后清空并停止，展开的片段不另开轮询', async () => {
  const initial = Promise.withResolvers<ContextReaderCatalog>()
  let reads = 0
  const { calls, checkPrivacy } = mount(
    ['context:read'],
    ({ action }) => {
      if (action === 'readEvidence') {
        return evidence
      }
      return ++reads === 1 ? initial.promise : new Response(null, { status: 403 })
    },
    content,
  )
  await expect.poll(() => reads).toBe(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  initial.resolve(first)
  await open.click()
  await expect.element(preview).toBeVisible()
  await vi.advanceTimersByTimeAsync(5001)
  await expect.element(unavailable).toBeVisible()
  expect(document.body.textContent).not.toContain(item.title)
  expect(preview.query()).toBeNull()
  await vi.advanceTimersByTimeAsync(15000)
  vi.useRealTimers()
  expect(calls).toEqual([
    { action: 'readerCatalog', input: { cursor } },
    { action: 'readEvidence', input: { ref: item.ref } },
    { action: 'readerCatalog', input: { cursor } },
  ])
  checkPrivacy()
})
