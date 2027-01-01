import '@/styles/index.css'

import { Can } from '@/components/can'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import {
  ContextInspectInputSchema,
  ContextInspectOutputSchema,
  type ContextEntry,
  type ContextInspectOutput,
} from '@verluma/contract'

import { mount as mountPage } from './assessment-browser.fixture'
import { BuildInspector } from './build-inspector'

function Inspector() {
  const [open, setOpen] = useState(true)
  return (
    <Can permission="context:write">
      {open && (
        <BuildInspector
          documentId=""
          buildId=""
          close={() => setOpen(false)}
          retry={vi.fn<(id: string) => void>()}
        />
      )}
    </Can>
  )
}

function mount(
  permissions: Parameters<typeof mountPage>[0],
  reply: Parameters<typeof mountPage>[1],
) {
  return mountPage(permissions, reply, <Inspector />)
}

const documentId = crypto.randomUUID()
const buildId = crypto.randomUUID()
const revisionId = crypto.randomUUID()
const parentId = crypto.randomUUID()
const dialog = page.getByRole('dialog')
const button = (name: string) => dialog.getByRole('button', { name, exact: true })
const previous = button('上一页')
const next = button('下一页')
const expand = button('查看完整依据')
const collapse = button('收起完整依据')
const inspect = { documentId, buildId, includeChunks: true, limit: 10 }
const status: ContextInspectOutput = {
  revisionId,
  state: 'current',
  parse: { status: 'done', attempt: 1 },
  index: { status: 'done', attempt: 1 },
  chunks: [],
}

function chunk(ordinal: number, text: string) {
  const line = ordinal + 1
  const entry: ContextEntry = {
    id: parentId,
    text,
    basis: { kind: 'document' },
    citations: [
      {
        revision: revisionId,
        location: '条款 ' + line,
        precision: 'exact',
        ref: 'opaque-' + ordinal,
        anchor: {
          kind: 'span',
          headingPath: ['规则'],
          startLine: line,
          endLine: line,
          startOffset: ordinal * 10,
          endOffset: line * 10,
        },
      },
    ],
  }
  return { ordinal, entry }
}

const first = ContextInspectOutputSchema.parse({ ...status, chunks: [chunk(0, '第一段')], next: 0 })
const second = ContextInspectOutputSchema.parse({
  ...status,
  chunks: [chunk(1, '第二段'), chunk(2, '第三段')],
})
const fullText = '第一段\n第二段\n第三段'
function full(ref: unknown): ContextEntry {
  const { entry } = chunk(0, fullText)
  const citation = entry.citations[0]!
  return {
    ...entry,
    citations: [
      { ...citation, ref: String(ref), anchor: { ...citation.anchor, endLine: 3, endOffset: 30 } },
    ],
  }
}

async function inspectProgress() {
  await dialog.getByLabelText('文档 ID').fill(documentId)
  await dialog.getByLabelText('构建 ID').fill(buildId)
  await button('查询进度').click()
}

async function start() {
  await inspectProgress()
  await button('查看分块').click()
  await expect.element(dialog.getByText('第一段', { exact: true })).toBeVisible()
}

const oversized = { ordinal: 0, startOffset: 0, endOffset: 524288 }

test('生产索引显示授权、复用进度、挂账批次和本构建已结算费用', async () => {
  await page.viewport(340, 640)
  const { calls, checkPrivacy } = mount(['context:write'], () => ({
    ...status,
    search: {
      terms: 'outdated',
      chunks: 8,
      tantivy: true,
      vector: {
        provider: 'siliconflow',
        model: 'Qwen/Qwen3-Embedding-8B',
        version: 'v1',
        dimensions: 1024,
        mode: 'hnsw',
        allowed: false,
        ready: 5,
        pending: 3,
        uncertain: 1,
        failed: 2,
        requests: 4,
        tokens: 111,
        elapsedMs: 398,
        costCny: '0.01020000',
      },
    },
  }))
  await inspectProgress()
  await expect.element(dialog.getByText(/词项索引已过期.*共 8 块/)).toBeVisible()
  await expect.element(dialog.getByText(/Tantivy 已启用/)).toBeVisible()
  await expect
    .element(dialog.getByText(/硅基流动.*Qwen3-Embedding-8B.*v1.*1024.*HNSW/))
    .toBeVisible()
  await expect.element(dialog.getByText(/无有效授权/)).toBeVisible()
  await expect.element(dialog.getByText(/就绪 5 块.*含复用.*未完成 3 块/)).toBeVisible()
  await expect.element(dialog.getByText(/已派发 4 批.*失败 2 批.*费用待核对 1 批/)).toBeVisible()
  await expect
    .element(dialog.getByText(/本构建已结算批次合计 111 Token.*0.01020000 元/))
    .toBeVisible()
  expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth + 1)
  expect(button('查看分块').query()).toBeNull()
  expect(calls).toHaveLength(1)
  checkPrivacy()
})

test('超长首块独占一页，只显示字节范围，按零游标翻到原件尾部并可重新核验上页', async () => {
  await page.viewport(320, 520)
  const tail = chunk(1, '尾部 ID-A001')
  const anchor = tail.entry.citations[0]!.anchor
  anchor.startOffset = 524289
  anchor.endOffset = 524303
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], ({ input }) => {
    const request = ContextInspectInputSchema.parse(input)
    if (!request.includeChunks) {
      return status
    }
    return request.after === undefined
      ? { ...status, oversized, next: 0 }
      : { ...status, chunks: [tail] }
  })
  await inspectProgress()
  await button('查看分块').click()
  const range = dialog.getByText(/此分块超出单页容量.*UTF-8 字节范围 \[0, 524288\)/)
  await expect.element(dialog.getByRole('heading', { name: '分块第 1 页' })).toHaveFocus()
  await expect.element(dialog.getByRole('heading', { name: '分块 1' })).toBeVisible()
  await expect.element(range).toBeVisible()
  expect(expand.query()).toBeNull()
  expect(dialog.getByText(tail.entry.text).query()).toBeNull()
  await expect.element(previous).toBeDisabled()
  expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth + 1)
  const bounds = dialog.element().getBoundingClientRect()
  expect(range.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.top)
  expect(next.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(bounds.bottom)
  next.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(dialog.getByRole('heading', { name: '分块第 2 页' })).toHaveFocus()
  await expect.element(dialog.getByText(tail.entry.text)).toBeVisible()
  await expect.element(dialog.getByText(/第 2 至 2 行.*\[524289, 524303\)/)).toBeVisible()
  expect(range.query()).toBeNull()
  await expect.element(next).toBeDisabled()
  previous.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(range).toBeVisible()
  expect(dialog.getByText(tail.entry.text).query()).toBeNull()
  expect(calls.slice(1).map(({ input }) => input)).toEqual([
    inspect,
    { ...inspect, after: 0 },
    inspect,
  ])
  checkPrivacy()
})

test('普通分块在正文前说明片段范围有限，超长末块没有下一页和展开入口', async () => {
  const end = { ordinal: 1, startOffset: 10, endOffset: 524298 }
  const { calls } = mount(['context:read', 'context:write'], ({ input }) => {
    if (!input.includeChunks) {
      return status
    }
    return input.after === undefined ? first : { ...status, oversized: end }
  })
  await start()
  const hint = dialog.getByText(/这里只显示检索片段.*展开完整依据/)
  await expect.element(hint).toBeVisible()
  expect(hint.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    dialog.getByText('第一段').element().getBoundingClientRect().top,
  )
  await next.click()
  await expect.element(dialog.getByRole('heading', { name: '分块 2' })).toBeVisible()
  await expect.element(dialog.getByText(/超出单页容量.*\[10, 524298\)/)).toBeVisible()
  expect(expand.query()).toBeNull()
  expect(hint.query()).toBeNull()
  await expect.element(previous).toBeEnabled()
  await expect.element(next).toBeDisabled()
  expect(calls[2]?.input).toEqual({ ...inspect, after: 0 })
})

test.each([
  ['进度夹带占位', { ...status, oversized }],
  ['混入正文', { ...first, oversized }],
  ['空范围', { ...status, oversized: { ...oversized, startOffset: 524288 } }],
  ['跳过序号', { ...status, oversized: { ...oversized, ordinal: 1 } }],
  ['游标错位', { ...status, oversized, next: 1 }],
  ['越界序号', { ...status, oversized: { ...oversized, ordinal: 2147483648 }, next: 2147483648 }],
  ['状态已失效', { ...status, oversized, state: 'withdrawn' }],
  ['修订不符', { ...status, oversized, revisionId: crypto.randomUUID() }],
] as const)('超限分块%s时拒绝显示范围、引用和页码', async (step, packet) => {
  const meta = step === '进度夹带占位'
  const { calls } = mount(['context:read', 'context:write'], ({ input }) =>
    meta || input.includeChunks ? packet : status,
  )
  await inspectProgress()
  if (!meta) {
    await button('查看分块').click()
  }
  await expect
    .element(dialog.getByRole('alert'))
    .toHaveTextContent('文档来源暂不可用，请稍后重试。')
  expect(dialog.getByText(/UTF-8 字节范围|分块第|第一段/).query()).toBeNull()
  expect(button('查看分块').query()).toBeNull()
  expect(next.query()).toBeNull()
  expect(calls).toHaveLength(meta ? 1 : 2)
})

test('分块分页接受零游标，多个子块共用一个完整依据入口，上一页按原构建重新核验', async () => {
  await page.viewport(340, 640)
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], ({ input, action }) => {
    if (action === 'open') {
      return full(input.ref)
    }
    const request = ContextInspectInputSchema.parse(input)
    if (!request.includeChunks) {
      return status
    }
    return request.after === undefined ? first : second
  })
  await start()
  expect(calls[1]?.input).toEqual(inspect)
  await expect.element(previous).toBeDisabled()
  await expect.element(next).toBeEnabled()
  next.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(dialog.getByRole('heading', { name: '分块第 2 页' })).toHaveFocus()
  expect(calls[2]?.input).toEqual({ ...inspect, after: 0 })
  expect(dialog.getByText('第一段').query()).toBeNull()
  await expect.element(dialog.getByText('第二段')).toBeVisible()
  await expect.element(dialog.getByText('第三段')).toBeVisible()
  await expect.element(dialog.getByText(/第 2 至 2 行.*\[10, 20\)/)).toBeVisible()
  await expect.element(dialog.getByText(/第 3 至 3 行.*\[20, 30\)/)).toBeVisible()
  expect(expand.all()).toHaveLength(1)
  expect(calls).toHaveLength(3)
  await expect.element(next).toBeDisabled()
  expand.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(collapse).toHaveAttribute('aria-expanded', 'true')
  await expect.element(dialog.getByText(/第 1 至 3 行.*\[0, 30\)/)).toBeVisible()
  expect(dialog.element().textContent).toContain(fullText)
  expect(dialog.element().textContent).not.toContain('opaque-')
  expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth + 1)
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  await collapse.click()
  expect(dialog.element().textContent).not.toContain(fullText)
  await expand.click()
  await expect.element(dialog.getByText(/第 1 至 3 行.*\[0, 30\)/)).toBeVisible()
  expect(calls.slice(3)).toEqual(Array(2).fill({ action: 'open', input: { ref: 'opaque-1' } }))
  await previous.click()
  await expect.element(dialog.getByRole('heading', { name: '分块第 1 页' })).toHaveFocus()
  expect(dialog.getByText('第二段').query()).toBeNull()
  expect(dialog.element().textContent).not.toContain(fullText)
  expect(calls[5]?.input).toEqual(inspect)
  checkPrivacy()
})

test('同页交错关联不同父依据时按原序展示分块，重查不沿用已展开的正文', async () => {
  await page.viewport(1024, 720)
  const middle = chunk(1, '第二段')
  middle.entry.id = crypto.randomUUID()
  const mixed = { ...status, chunks: [chunk(0, '第一段'), middle, chunk(2, '第三段')] }
  const { calls } = mount(['context:read', 'context:write'], ({ action, input }) => {
    if (action === 'open') {
      return full(input.ref)
    }
    return input.includeChunks ? mixed : status
  })
  await start()
  expect(
    dialog
      .getByRole('heading', { name: /^分块 \d+$/ })
      .elements()
      .map((h) => h.textContent),
  ).toEqual(['分块 1', '分块 2', '分块 3'])
  await button('定位到分块 3 · 条款 3').click()
  await expect.element(dialog.getByRole('heading', { name: '分块 3' })).toHaveFocus()
  const current = dialog.getByText('当前发布版本').element().getBoundingClientRect()
  const target = dialog.getByRole('heading', { name: '分块 3' }).element().getBoundingClientRect()
  expect(current.right).toBeLessThan(target.left)
  expect(button('定位到分块 3 · 条款 3').element().getBoundingClientRect().bottom).toBeLessThan(
    target.top,
  )
  expect(target.bottom).toBeLessThan(dialog.element().getBoundingClientRect().bottom)
  expect(calls).toHaveLength(2)
  expect(expand.elements()).toHaveLength(2)
  await expand.last().click()
  await expect.element(dialog.getByText(/第 1 至 3 行.*\[0, 30\)/)).toBeVisible()
  await button('查看分块').click()
  await expect.poll(() => calls.length).toBe(4)
  await expect.element(dialog.getByText('第一段', { exact: true })).toBeVisible()
  expect(collapse.query()).toBeNull()
  expect(dialog.element().textContent).not.toContain(fullText)
})

test.each([
  '翻页拒绝',
  '翻页换版',
  '翻页乱序',
  '翻页跳号',
  '翻页占位回退',
  '翻页超量',
  '翻页游标错位',
  '引用拒绝',
  '引用换版',
  '引用错位',
  '引用父证据变化',
])('%s后清空分块、完整依据与旧状态', async (step) => {
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], ({ input, action }) => {
    if (action === 'inspect' && input.after === undefined) {
      return input.includeChunks ? first : status
    }
    if (step.endsWith('拒绝')) {
      return Response.json(
        { json: { defined: true, code: 'FORBIDDEN', message: '无权访问' } },
        { status: 403 },
      )
    }
    if (step === '翻页乱序') {
      return { ...second, chunks: second.chunks.toReversed() }
    }
    if (step === '翻页跳号') {
      return { ...second, chunks: [chunk(2, '第三段')] }
    }
    if (step === '翻页占位回退') {
      return { ...status, oversized, next: 0 }
    }
    if (step === '翻页超量') {
      return { ...second, chunks: Array.from({ length: 11 }, (_, i) => chunk(i + 1, '第二段')) }
    }
    if (step === '翻页游标错位') {
      return { ...second, next: 1 }
    }
    if (action === 'inspect') {
      return { ...second, revisionId: crypto.randomUUID() }
    }
    if (step === '引用错位') {
      return full('opaque-unknown')
    }
    const entry = full(input.ref)
    if (step === '引用父证据变化') {
      return { ...entry, id: crypto.randomUUID() }
    }
    return { ...entry, citations: [{ ...entry.citations[0], revision: crypto.randomUUID() }] }
  })
  await start()
  const target = step.startsWith('引用') ? expand : next
  expect(target.query()).not.toBeNull()
  await target.click()
  await expect
    .element(dialog.getByRole('alert'))
    .toHaveTextContent('文档来源暂不可用，请稍后重试。')
  expect(dialog.getByText('当前发布版本').query()).toBeNull()
  expect(dialog.element().textContent).not.toContain('第一段')
  expect(dialog.element().textContent).not.toContain('第二段')
  expect(next.query()).toBeNull()
  expect(calls).toHaveLength(3)
  checkPrivacy()
})

test.each(['下一页', '查看完整依据'])(
  '%s在途撤回权限，立即清除并中止，迟到正文不得恢复',
  async (label) => {
    let aborted = false
    const { calls, revoke, checkPrivacy } = mount(
      ['context:read', 'context:write'],
      ({ input, action }, signal) => {
        if (action === 'inspect' && input.after === undefined) {
          return input.includeChunks ? first : status
        }
        return new Promise((resolve) => {
          signal!.addEventListener('abort', () => {
            aborted = true
            resolve(action === 'open' ? full(input.ref) : second)
          })
        })
      },
    )
    await start()
    expect(button(label).query()).not.toBeNull()
    await button(label).click()
    await expect.poll(() => calls.length).toBe(3)
    expect(dialog.element().textContent.includes('第一段')).toBe(label === '查看完整依据')
    revoke()
    await expect.poll(() => aborted).toBe(true)
    await expect.element(dialog).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('第一段')
    expect(document.body.textContent).not.toContain('第二段')
    checkPrivacy()
  },
)

test('切到后台后分块和完整依据同时清除，返回时不自动恢复', async () => {
  const { calls } = mount(['context:read', 'context:write'], ({ input, action }) => {
    if (action === 'open') {
      return full(input.ref)
    }
    return input.includeChunks ? first : status
  })
  await start()
  await expand.click()
  await expect.element(dialog.getByText(/第 1 至 3 行.*\[0, 30\)/)).toBeVisible()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
  } finally {
    hidden.mockRestore()
    document.dispatchEvent(new Event('visibilitychange'))
  }
  await expect.element(button('查看分块')).not.toBeInTheDocument()
  expect(dialog.element().textContent).not.toContain('第一段')
  expect(dialog.element().textContent).not.toContain('第二段')
  await expect.element(button('查询进度')).toBeEnabled()
  expect(calls).toHaveLength(3)
})

test('仅用摘要核对本地 PDF，匹配后按页与区域双向定位，关闭释放地址', async () => {
  await page.viewport(360, 720)
  const chunks = [chunk(0, '第一段'), chunk(1, '第二段')]
  for (const { ordinal, entry } of chunks) {
    const line = ordinal + 1
    entry.citations[0]!.source = {
      format: 'pdf',
      reviewRequired: false,
      regions: [
        {
          kind: 'page',
          page: line,
          firstLine: line,
          lastLine: line,
          method: 'native',
          box: [0.1, 0.2, 0.6, 0.5],
        },
      ],
    }
  }
  const release = vi.spyOn(URL, 'revokeObjectURL')
  const pdf = new File(['%PDF-1.7\n本地原件仅用于核对\n%%EOF'], '采购说明.pdf', {
    type: 'application/pdf',
  })
  const pdfSha256 = new Uint8Array(
    await crypto.subtle.digest('SHA-256', await pdf.arrayBuffer()),
  ).toHex()
  const { calls, checkPrivacy } = mount(['context:write', 'context:read'], ({ input }) => {
    if (!input.includeChunks) {
      return status
    }
    return {
      ...status,
      chunks,
      ...(typeof input.pdfSha256 === 'string' && { pdfMatches: input.pdfSha256 === pdfSha256 }),
    }
  })
  await start()
  const field = dialog.getByLabelText('对照本地 PDF 原件', { exact: true })
  await field.upload(new File(['错误文件'], '错误.pdf'))
  await expect.element(dialog.getByText(/请选取本次上传的 PDF/)).toBeVisible()
  expect(calls).toHaveLength(2)
  await field.upload(new File(['%PDF-1.7 差异原件'], '另一份.pdf'))
  await expect.element(dialog.getByText(/文件与当前发布修订不匹配/)).toBeVisible()
  expect(dialog.element().querySelector('iframe')).toBeNull()
  await field.upload(pdf)
  await expect.element(button('关闭原件')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ ...inspect, pdfSha256 })
  expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth + 1)
  await button('对照原件第 2 页').click()
  const marker = button('第 2 页 · 分块 2 · 第 2 行')
  await expect.element(marker).toBeVisible()
  const src = dialog.element().querySelector('iframe')!.src
  expect(src).toContain('#page=2')
  await marker.click()
  await expect.element(dialog.getByRole('heading', { name: '分块 2' })).toHaveFocus()
  await button('关闭原件').click()
  await expect.element(button('对照本地 PDF 原件')).toBeVisible()
  expect(dialog.element().querySelector('iframe')).toBeNull()
  expect(calls).toHaveLength(4)
  expect(release).toHaveBeenCalledWith(src.split('#')[0])
  release.mockRestore()
  checkPrivacy()
})
