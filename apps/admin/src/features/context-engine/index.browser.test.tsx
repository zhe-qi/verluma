import '@/styles/index.css'

import {
  DocumentAnswer,
  documentLocators,
  documentReadPermissions,
} from '@/app/modules/context-engine.gen'
import { LayoutProvider } from '@/context/layout-provider'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import {
  ContextTraceOutputSchema,
  ContextViewSchema,
  type ContextEntry,
  type ContextView,
} from '@verluma/contract'

import { contextRouter } from './assessment-browser.fixture'

const button = (name: string) => page.getByRole('button', { name, exact: true })
const input = (name: string) => page.getByRole('textbox', { name, exact: true })
const dialog = page.getByRole('dialog')
const confirm = (name: string) => dialog.getByRole('button', { name, exact: true })

const catalogCall = { action: 'catalog', input: { limit: 10 } }
const collectionId = crypto.randomUUID()
const documentId = crypto.randomUUID()
const revisionId = crypto.randomUUID()
const buildId = crypto.randomUUID()
const catalog = {
  rows: [
    {
      documentId,
      collectionId,
      collectionName: '原集合',
      title: '原文档',
      state: 'building',
      enabled: true,
      latestBuildId: buildId,
      activeBuildId: null,
    },
  ],
  formats: ['txt'],
}
const versions = {
  documentId,
  latestBuildId: buildId,
  rows: [
    {
      revisionId,
      buildId,
      revisionNo: '1',
      publishSeq: '1',
      parser: 'utf8-v1',
      splitter: 'structure-v1',
      recordedAt: '2026-01-01T00:00:00Z',
      releasedAt: null,
      validFrom: null,
      validTo: null,
      active: false,
      eligible: true,
      latest: true,
      revoked: false,
      parse: 'done',
      index: 'failed',
    },
  ],
  audiences: {
    document: { mode: 'inherit' },
    collection: { mode: 'all' },
    version: 'a'.repeat(64),
  },
}
const ref = 'opaque:abc/def+ghi=='
const entry: ContextEntry = {
  id: 'one',
  text: '检索中的文档依据',
  basis: { kind: 'document' },
  citations: [
    {
      ref,
      revision: revisionId,
      location: '导出制度',
      precision: 'exact',
      anchor: {
        kind: 'span',
        headingPath: ['制度', '导出'],
        startLine: 2,
        endLine: 3,
        startOffset: 6,
        endOffset: 34,
      },
    },
  ],
}
const view: ContextView = {
  version: 1,
  runId: crypto.randomUUID(),
  degraded: false,
  entries: [entry],
  coverage: [
    { needId: 'document', result: { status: 'supported', entryIds: ['one'] } },
    { needId: 'selfExport', result: { status: 'gap', reason: 'notChecked' } },
  ],
}

function mount(
  permissions: AdminAuthProfile['permissions'],
  respond: (action: string, signal?: AbortSignal | null) => unknown,
  content?: React.ReactNode,
) {
  const { auth } = useAuthStore.getState()
  const user: AdminAuthProfile = {
    id: crypto.randomUUID(),
    name: '管理员',
    username: null,
    isSuperAdmin: false,
    permissions,
    roles: [],
    departmentName: null,
    avatarUrl: null,
    mustChangePassword: false,
    twoFactorEnabled: false,
  }
  useAuthStore.setState({ auth: { ...auth, user } })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient()
  const calls: Array<{ action: string; input: Record<string, unknown> }> = []
  const original = location.href
  const assistant = useAiAssistantStore.getState()
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const request = new URL(url instanceof Request ? url.url : String(url), location.href)
    expect(request.search).toBe('')
    expect(init?.method).toBe('POST')
    expect(request.pathname).toMatch(/^\/api\/rpc\/admin\/contextEngine\/\w+$/)
    const action = request.pathname.split('/').at(-1) ?? ''
    const input = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
    calls.push({ action, input })
    const result = await respond(action, init?.signal)
    return result instanceof Response ? result : Response.json({ json: result })
  })
  onTestFinished(() => {
    fetcher.mockRestore()
    root.unmount()
    client.clear()
    useAuthStore.setState({ auth })
    host.remove()
    return page.viewport(1024, 720)
  })
  const router = contextRouter(permissions)
  root.render(
    <QueryClientProvider client={client}>
      <LayoutProvider>{content ?? router.element}</LayoutProvider>
    </QueryClientProvider>,
  )
  return {
    visit: router.visit,
    calls,
    stripPermissions: () =>
      useAuthStore.setState({ auth: { ...auth, user: { ...user, permissions: [] } } }),
    checkPrivacy: () => {
      expect(location.href).toBe(original)
      expect(client.getQueryCache().getAll()).toEqual([])
      expect(client.getMutationCache().getAll()).toEqual([])
      expect(useAiAssistantStore.getState()).toBe(assistant)
    },
  }
}

test('只读检索不预取，解释导出仅显示制度；每次打开引用均复读，复核失败清空旧结果', async () => {
  let reads = 0
  const { calls, checkPrivacy } = mount(['context:read'], (action) => {
    if (action === 'resolve') {
      return view
    }
    if (++reads === 1) {
      return { ...entry, text: '服务端重新核验的原文' }
    }
    return Response.json(
      { json: { defined: true, code: 'FORBIDDEN', message: '无权访问' } },
      { status: 403 },
    )
  })
  const search = button('检索')
  await expect.element(search).toBeVisible()
  expect(button('创建空文档').query()).toBeNull()
  expect(page.getByText('检索与交付').query()).toBeNull()
  expect(calls).toHaveLength(0)
  await input('输入问题或关键词检索已发布的文档').fill('  导出关键词  ')
  await page.getByRole('switch').click()
  await search.click()
  await expect.element(page.getByText('未核验你的个人导出资格。')).toBeVisible()
  expect(calls).toEqual([
    { action: 'resolve', input: { version: 1, task: 'explainExport', query: '导出关键词' } },
  ])
  const citation = button('查看引用 · 导出制度')
  await citation.click()
  await expect.element(dialog.getByText('服务端重新核验的原文')).toBeVisible()
  await expect.element(dialog.getByText(/第 2 至 3 行/)).toBeVisible()
  await confirm('关闭').click()
  await citation.click()
  await expect.element(page.getByText(entry.text)).not.toBeInTheDocument()
  expect(calls.slice(1)).toEqual(Array(2).fill({ action: 'open', input: { ref } }))
  checkPrivacy()
})

function tracePacket(result: ContextView, replayId?: string) {
  return ContextTraceOutputSchema.parse({
    view: result,
    replayId,
    replayed: !replayId,
    manifest: {
      version: 1,
      backend: 'postgres-v2',
      segment: 'jieba-v2',
      reranker: 'none',
      assembly: 'ranked',
      meter: 'utf8-v1',
      bytes: 200,
      retried: false,
      stages: [],
      decisions: [],
    },
  })
}

test('快速检索、调试和回放都在正文前提示任一引用的复核要求，普通文档不误报', async () => {
  await page.viewport(340, 640)
  const citation = entry.citations[0]!
  const replayId = crypto.randomUUID()
  let attempts = 0
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action) => {
    attempts++
    if (attempts === 4) {
      return view
    }
    const source =
      attempts === 2
        ? {
            format: 'pdf',
            reviewRequired: true,
            regions: [
              {
                kind: 'page',
                method: 'ocr',
                page: 1,
                box: [0, 0, 1, 1],
                firstLine: 4,
                lastLine: 4,
              },
            ],
          }
        : {
            format: 'csv',
            reviewRequired: true,
            regions: [
              {
                kind: 'cells',
                role: 'footnote',
                sheet: '报价',
                startRow: 4,
                endRow: 4,
                startColumn: 1,
                endColumn: 2,
                firstLine: 4,
                lastLine: 4,
              },
            ],
          }
    const checked = ContextViewSchema.parse({
      ...view,
      entries: [
        {
          ...entry,
          text: '需复核的摘录 ' + attempts,
          citations: [
            citation,
            {
              ...citation,
              location: '另附说明',
              source,
              anchor: {
                ...citation.anchor,
                startLine: 4,
                endLine: 4,
                startOffset: 35,
                endOffset: 55,
              },
            },
          ],
        },
      ],
    })
    if (action === 'resolve') {
      return checked
    }
    return tracePacket(checked, attempts === 2 ? replayId : undefined)
  })
  const warning = page.getByText('需要核对原件，不能仅凭提取结果确认事实。')
  async function verify(name: string, number: number) {
    await button(name).click()
    const body = page.getByText('需复核的摘录 ' + number)
    await expect.element(body).toBeVisible()
    await expect.element(warning).toBeVisible()
    expect(warning.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.element().getBoundingClientRect().top,
    )
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  }
  await input('输入问题或关键词检索已发布的文档').fill('折扣')
  await verify('检索', 1)
  await page.getByText('检索与交付').click()
  await verify('调试检索', 2)
  await verify('回放本次编译', 3)
  await button('检索').click()
  await expect.element(page.getByText(entry.text)).toBeVisible()
  expect(warning.query()).toBeNull()
  expect(calls.map(({ action }) => action)).toEqual(['resolve', 'trace', 'trace', 'resolve'])
  expect(calls[2]?.input.replayId).toBe(replayId)
  checkPrivacy()
})

const searchField = input('输入问题或关键词检索已发布的文档')
const citation = button('查看引用 · 导出制度')
const refreshed = { ...entry, text: '服务端重新核验的原文' }
const searchExpired = page.getByText(/已清除检索结果。请重新检索/)

function hideSearch() {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
  } finally {
    hidden.mockRestore()
    document.dispatchEvent(new Event('visibilitychange'))
  }
}

async function searchAs(mode: string) {
  await searchField.fill('导出条件')
  if (mode === '调试' || mode === '回放') {
    await page.getByText('检索与交付').click()
    await button('调试检索').click()
    if (mode === '回放') {
      await button('回放本次编译').click()
    }
  } else {
    await userEvent.keyboard('{Enter}')
  }
}

async function cleared(keepCard = false) {
  await expect.element(keepCard ? citation : searchExpired).toBeVisible()
  await expect.element(dialog).not.toBeInTheDocument()
  expect(!!searchExpired.query()).toBe(!keepCard)
  expect(document.body.textContent.includes(entry.text)).toBe(keepCard)
  expect(document.body.textContent).not.toContain(refreshed.text)
  expect(document.body.textContent).not.toContain('postgres-v2')
  expect(button('回放本次编译').query()).toBeNull()
  expect(!!citation.query()).toBe(keepCard)
  await expect.element(keepCard ? citation : button('检索')).toBeEnabled()
}

test.each(['快速检索', '调试', '回放', '详情'])(
  '%s回包到达时已经过期，不得将旧正文插入页面',
  async (mode) => {
    const stale = {
      ...entry,
      basis: { ...entry.basis, validTo: new Date(Date.now() - 1000).toISOString() },
      text: '已经到期的条款',
    }
    const result = { ...view, entries: [stale] }
    let traces = 0
    const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action) => {
      if (action === 'open') {
        return stale
      }
      if (action === 'trace') {
        return mode === '回放' && ++traces === 1
          ? tracePacket(view, crypto.randomUUID())
          : tracePacket(result)
      }
      return mode === '详情' ? view : result
    })
    let exposed = false
    const observer = new MutationObserver((changes) => {
      if (
        changes.some((change) =>
          [...change.addedNodes].some((node) => node.textContent?.includes(stale.text)),
        )
      ) {
        exposed = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      await searchAs(mode)
      if (mode === '详情') {
        await citation.click()
      }
      await expect.poll(() => exposed || !!searchExpired.query()).toBe(true)
      expect(exposed).toBe(false)
      await cleared()
      expect(calls).toHaveLength(mode === '回放' || mode === '详情' ? 2 : 1)
      checkPrivacy()
    } finally {
      observer.disconnect()
    }
  },
)

test.each(['快速检索', '调试', '回放'])(
  '%s和详情切到后台同时清空，返回不自动重发',
  async (mode) => {
    await page.viewport(340, 640)
    let traces = 0
    const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action) => {
      if (action === 'open') {
        return refreshed
      }
      return action === 'trace'
        ? tracePacket(view, ++traces === 1 ? crypto.randomUUID() : undefined)
        : view
    })
    await searchAs(mode)
    await expect.poll(() => !!page.getByText(/已按原候选重编译/).query()).toBe(mode === '回放')
    await citation.click()
    await expect.element(dialog.getByText(refreshed.text)).toBeVisible()
    hideSearch()
    await cleared()
    expect(calls.map(({ action }) => action)).toEqual([
      ...(mode === '快速检索' ? ['resolve'] : mode === '调试' ? ['trace'] : ['trace', 'trace']),
      'open',
    ])
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    await button('检索').click()
    await expect.element(page.getByText(entry.text)).toBeVisible()
    expect(searchExpired.query()).toBeNull()
    checkPrivacy()
  },
)

test.each([
  ['快速检索', '第二条依据'],
  ['调试', '详情'],
  ['回放', '在途详情'],
] as const)('%s持续在前台，%s率先到期时清除全部检索内容，拒收迟到正文', async (mode, step) => {
  let aborted = false
  let traces = 0
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action, signal) => {
    const basis = {
      kind: 'document' as const,
      validTo: new Date(Date.now() + 1000).toISOString(),
    }
    if (action === 'open') {
      if (step === '在途详情') {
        return new Promise((resolve) => {
          signal!.addEventListener('abort', () => {
            aborted = true
            resolve(refreshed)
          })
        })
      }
      return step === '详情' ? { ...refreshed, basis } : refreshed
    }
    const second = {
      ...entry,
      id: 'two',
      text: '第二份制度',
      basis: step === '详情' ? entry.basis : basis,
      citations: [{ ...entry.citations[0]!, ref: 'other', location: '补充说明' }],
    }
    const result = ContextViewSchema.parse({ ...view, entries: [entry, second] })
    return action === 'trace'
      ? tracePacket(result, ++traces === 1 ? crypto.randomUUID() : undefined)
      : result
  })
  await searchAs(mode)
  await expect.element(page.getByText('第二份制度')).toBeVisible()
  await citation.click()
  await expect.element(dialog).toBeVisible()
  await expect.poll(() => !!dialog.getByText(refreshed.text).query()).toBe(step !== '在途详情')
  await cleared()
  expect(document.body.textContent).not.toContain('第二份制度')
  expect(aborted).toBe(step === '在途详情')
  expect(calls.map(({ action }) => action)).toEqual([
    ...(mode === '快速检索' ? ['resolve'] : mode === '调试' ? ['trace'] : ['trace', 'trace']),
    'open',
  ])
  checkPrivacy()
})

test.each(['快速检索', '调试', '回放', '详情', '关闭详情'])(
  '%s在途时中断，晚到数据不可再次打开',
  async (mode) => {
    const pending = Promise.withResolvers<unknown>()
    let inFlight: AbortSignal | null | undefined
    let traces = 0
    const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action, signal) => {
      if (action === 'resolve' && mode.endsWith('详情')) {
        return view
      }
      if (mode === '回放' && ++traces === 1) {
        return tracePacket(view, crypto.randomUUID())
      }
      inFlight = signal
      return pending.promise
    })
    await searchAs(mode)
    if (mode.endsWith('详情')) {
      await citation.click()
    }
    await expect.poll(() => !!inFlight).toBe(true)
    await expect.poll(() => !!dialog.query()).toBe(mode.endsWith('详情'))
    if (mode === '关闭详情') {
      await userEvent.keyboard('{Escape}')
    } else {
      hideSearch()
    }
    pending.resolve(
      mode.endsWith('详情') ? refreshed : mode === '快速检索' ? view : tracePacket(view),
    )
    await expect.poll(() => inFlight?.aborted).toBe(true)
    await cleared(mode === '关闭详情')
    expect(calls).toHaveLength(mode === '回放' || mode.endsWith('详情') ? 2 : 1)
    checkPrivacy()
  },
)

test('只写用户在窄屏建全员集合、提交、重试和撤销，正文按原样发送且不进缓存', async () => {
  await page.viewport(375, 720)
  let attempts = 0
  const { calls, checkPrivacy } = mount(['context:write'], (action) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'versions') {
      return versions
    }
    if (action === 'createDocument') {
      return { collectionId, documentId }
    }
    if (action === 'revoke') {
      return { revoked: true }
    }
    if (++attempts === 1) {
      throw new TypeError('网络中断')
    }
    return {
      revisionId,
      buildId: crypto.randomUUID(),
      publishSeq: '9007199254740993',
      created: false,
    }
  })
  await button('更多操作').first().click()
  await page.getByRole('menuitem', { name: '录入正文' }).click()
  expect(button('检索').query()).toBeNull()
  await dialog.getByRole('switch', { name: '新建全员集合' }).click()
  await expect.element(dialog.getByText(/所有拥有阅读权限的成员/)).toBeVisible()
  await input('新集合名称').fill('制度')
  await dialog.getByRole('checkbox', { name: '我已确认资料的可见范围' }).click()
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  const body = '  保留空白的正文\n 第二行  '
  await input('文档标题').fill(' 标题 ')
  await input('正文').fill('a'.repeat(32_769))
  await confirm('录入正文').click()
  await expect.element(page.getByText('最多输入 32768 个字符。')).toBeVisible()
  expect(calls).toEqual([catalogCall])
  await input('正文').fill(body)
  await confirm('录入正文').click()
  await expect.element(input('正文')).toHaveValue(body)
  await confirm('录入正文').click()
  await expect.element(page.getByText('发布序号 9007199254740993')).toBeVisible()
  expect(calls[1]).toEqual({ action: 'createDocument', input: { collectionName: '制度' } })
  expect(calls[2]).toEqual({
    action: 'submit',
    input: { documentId, title: '标题', body, requestKey: expect.any(String) },
  })
  expect(calls[3]).toEqual(calls[2])
  await button('原文档').click()
  await button('撤销修订').click()
  await expect.element(dialog.getByText(new RegExp(revisionId))).toBeVisible()
  await confirm('确认撤销').click()
  await expect.element(page.getByText('修订已撤销。')).toBeVisible()
  expect(calls.find((c) => c.action === 'revoke')).toEqual({
    action: 'revoke',
    input: { documentId, revisionId },
  })
  checkPrivacy()
})

test('已有集合建档不扩大受众，写入后清除旧检索，权限变化后隐藏操作和结果', async () => {
  const { calls, stripPermissions, visit } = mount(['context:read', 'context:write'], (action) =>
    action === 'catalog'
      ? catalog
      : action === 'resolve'
        ? { ...view, coverage: view.coverage.slice(0, 1) }
        : action === 'submit'
          ? { revisionId, buildId, publishSeq: '1', created: true }
          : { collectionId, documentId },
  )
  await input('输入问题或关键词检索已发布的文档').fill('制度')
  await button('检索').click()
  await expect.element(page.getByText(entry.text)).toBeVisible()
  expect(calls[0]?.input.task).toBe('lookup')
  visit('library')
  await button('录入正文').click()
  await input('文档标题').fill('制度')
  await input('正文').fill('制度正文')
  await expect.element(confirm('录入正文')).toBeDisabled()
  await confirm('所属集合').click()
  await page
    .getByRole('dialog', { name: '选择集合' })
    .getByRole('button', { name: '原集合' })
    .click()
  await expect.element(confirm('录入正文')).toBeDisabled()
  await dialog.getByRole('checkbox', { name: '我已确认资料的可见范围' }).click()
  await confirm('录入正文').click()
  await expect.element(page.getByText('发布序号 1')).toBeVisible()
  expect(calls.find((c) => c.action === 'createDocument')).toEqual({
    action: 'createDocument',
    input: { collectionId },
  })
  expect(page.getByText(entry.text).query()).toBeNull()
  stripPermissions()
  await expect.element(button('录入正文')).not.toBeInTheDocument()
  expect(button('检索').query()).toBeNull()
  expect(page.getByText('发布序号 1').query()).toBeNull()
})

test('助手只保留定位字段，展示和点击分别核验，修订不符立即清除摘录', async () => {
  expect(documentReadPermissions).toEqual(['context:read'])
  const source = { ref, revision: revisionId, first: 16, last: 16 }
  expect(documentLocators({ sources: [{ ...source, text: '未核对的正文' }] })).toBeNull()
  const result = documentLocators({ sources: [source], query: '私有问题' })
  expect(result).toEqual({ sources: [source] })
  let reads = 0
  const { calls, checkPrivacy } = mount(
    ['context:read'],
    () => ({
      ...entry,
      text: '第一行\n获准的摘录\n末行',
      citations: [
        {
          ...entry.citations[0]!,
          revision: ++reads <= 2 ? revisionId : crypto.randomUUID(),
          anchor: { ...entry.citations[0]!.anchor, startLine: 15, endLine: 17 },
        },
      ],
    }),
    <DocumentAnswer result={result} />,
  )
  await expect.element(page.getByText('获准的摘录')).toBeVisible()
  expect(page.getByText('第一行').query()).toBeNull()
  await page.getByRole('button', { name: /查看引用/ }).click()
  await expect.element(dialog.getByText(/修订 ID/)).toBeVisible()
  await expect.element(dialog.getByText('获准的摘录', { exact: true })).toBeVisible()
  await confirm('关闭').click()
  await page.getByRole('button', { name: /查看引用/ }).click()
  await expect.element(page.getByText(/文档来源暂不可用/)).toBeVisible()
  expect(page.getByText('获准的摘录').query()).toBeNull()
  expect(calls).toEqual(Array.from({ length: 3 }, () => ({ action: 'open', input: { ref } })))
  checkPrivacy()
})

test('按回执检查失败阶段，重提只沿用文档 ID，写入者不预取分块', async () => {
  await page.viewport(375, 720)
  const { calls, checkPrivacy } = mount(['context:write'], (action) =>
    action === 'catalog'
      ? catalog
      : action === 'versions'
        ? versions
        : {
            revisionId,
            state: 'requested',
            parse: { status: 'done', attempt: 1 },
            index: { status: 'failed', attempt: 3 },
            chunks: [],
          },
  )
  await button('原文档').click()
  await button('检查构建').click()
  expect(calls.map((c) => c.action)).toEqual(['catalog', 'versions'])
  await confirm('查询进度').click()
  await expect.element(dialog.getByText('失败 · 已尝试 3 次')).toBeVisible()
  expect(calls).toEqual([
    catalogCall,
    { action: 'versions', input: expect.objectContaining({ documentId }) },
    { action: 'inspect', input: { documentId, buildId, includeChunks: false } },
  ])
  expect(button('查看分块').query()).toBeNull()
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  await confirm('修正后重新提交').click()
  await expect.element(dialog.getByText(new RegExp(documentId))).toBeVisible()
  await expect.element(input('正文')).toHaveValue('')
  expect(calls).toHaveLength(3)
  checkPrivacy()
})

test('查看分块显式读取，复核失败后清除正文和状态', async () => {
  let attempts = 0
  const { calls, checkPrivacy, visit } = mount(['context:read', 'context:write'], (action) =>
    action === 'catalog'
      ? catalog
      : action === 'versions'
        ? versions
        : ++attempts === 3
          ? Response.json(
              { json: { defined: true, code: 'FORBIDDEN', message: '无权访问' } },
              { status: 403 },
            )
          : {
              revisionId,
              state: 'current',
              parse: { status: 'done', attempt: 1 },
              index: { status: 'done', attempt: 2 },
              chunks: attempts === 1 ? [] : [{ ordinal: 0, entry }],
            },
  )
  visit('library')
  await button('原文档').click()
  await button('检查构建').click()
  await confirm('查询进度').click()
  await confirm('查看分块').click()
  await expect.element(dialog.getByText(entry.text)).toBeVisible()
  expect(calls[3]?.input).toEqual({ documentId, buildId, includeChunks: true, limit: 10 })
  await confirm('查看分块').click()
  await expect.element(dialog.getByText(entry.text)).not.toBeInTheDocument()
  await expect.element(confirm('查看分块')).not.toBeInTheDocument()
  checkPrivacy()
})

test('调试校验预算，回放只用一次，切回普通检索不携带调试信息', async () => {
  const replayId = crypto.randomUUID()
  let replayed = false
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], (action) => {
    if (action === 'resolve') {
      return view
    }
    const result = tracePacket(view, replayed ? undefined : replayId)
    result.manifest.retrieval = {
      needs: 1,
      rewrites: 0,
      candidates: 5,
      fusion: 'rrf',
      fallback: false,
      sources: { lexical: 3, disk: 2, vector: 1, warmed: 4, strategy: 'exactFallback' },
    }
    result.manifest.stages.push({ stage: 'search', elapsedMs: 3, status: 'ok' })
    result.manifest.decisions.push({ position: 1, rank: 1, score: 2, delivered: 1, level: 'full' })
    replayed = true
    return result
  })
  await input('输入问题或关键词检索已发布的文档').fill('制度')
  await page.getByText('检索与交付').click()
  const budget = input('输入预算（字节）')
  await budget.fill('0')
  await expect.element(button('调试检索')).toBeDisabled()
  await budget.fill('800')
  await button('调试检索').click()
  await expect.element(page.getByText('#1 正文')).toBeVisible()
  const sources = page.getByText(/词法 3.*磁盘 2.*向量 1.*回退精确搜索.*Tantivy 新增 4 块/)
  await expect.element(sources).toBeVisible()
  await button('回放本次编译').click()
  await expect.element(page.getByText(/已按原候选重编译/)).toBeVisible()
  await expect.element(sources).toBeVisible()
  expect(button('回放本次编译').query()).toBeNull()
  await button('检索').click()
  await expect.poll(() => calls.length).toBe(3)
  const normal = { version: 1, task: 'lookup', query: '制度' }
  const request = { ...normal, maxInputTokens: 800 }
  expect(calls).toEqual([
    { action: 'trace', input: { request } },
    { action: 'trace', input: { request, replayId } },
    { action: 'resolve', input: normal },
  ])
  expect(page.getByText('#1 正文').query()).toBeNull()
  expect(sources.query()).toBeNull()
  checkPrivacy()
})
