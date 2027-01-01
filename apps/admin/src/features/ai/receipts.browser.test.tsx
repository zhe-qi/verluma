import '@/styles/index.css'

import { documentReadPermissions } from '@/app/modules/context-engine.gen'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LayoutProvider } from '@/context/layout-provider'
import { SearchProvider } from '@/context/search-provider'
import { DictsPage } from '@/features/system/dicts'
import { NoticesPage } from '@/features/system/notices'
import { appHotkeys } from '@/lib/app-hotkeys'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { AppHotkeysProvider } from '@tanstack/react-hotkeys'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { assert, expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { captureFormRun } from './use-form-run'

const button = (name: string) => page.getByRole('button', { name, exact: true })
const ok = (json: unknown) => Response.json({ json })
const future = new Date(Date.now() + 120000).toISOString()
const expired = '2020-01-01T00:00:00Z'

async function mount(
  pathname: '/system/notices' | '/system/dicts',
  handle: (path: string, data: Record<string, unknown>) => Promise<Response>,
) {
  await page.viewport(360, 740)
  const { auth } = useAuthStore.getState()
  const actorId = crypto.randomUUID()
  const previous = location.href
  const key =
    pathname === '/system/dicts'
      ? 'ai.dict.pending'
      : 'ai.form.pending.' + JSON.stringify([actorId, pathname])
  const previousValue = sessionStorage.getItem(key)
  sessionStorage.removeItem(key)
  history.replaceState(null, '', pathname)
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: actorId,
        name: '演示账号',
        username: 'test',
        avatarUrl: null,
        departmentName: null,
        permissions: [
          'ai:use',
          'notice:read',
          'notice:write',
          'dict:read',
          'dict:write',
          ...documentReadPermissions,
        ],
        roles: [],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [pathname] }),
    routeTree: createRootRoute({
      component: () => (
        <SearchProvider>
          {pathname === '/system/notices' ? <NoticesPage /> : <DictsPage />}
        </SearchProvider>
      ),
    }),
  })
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : String(url), location.href).pathname
    if (path.endsWith('/list')) {
      return ok({ items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } })
    }
    return handle(path, typeof init?.body === 'string' ? JSON.parse(init.body).json : {})
  })
  let version = 0
  function render() {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <LayoutProvider>
              <AppHotkeysProvider appHotkeys={appHotkeys}>
                <RouterProvider key={++version} router={router} />
              </AppHotkeysProvider>
            </LayoutProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    )
  }
  onTestFinished(() => {
    root.unmount()
    host.remove()
    client.clear()
    fetcher.mockRestore()
    useAuthStore.setState({ auth })
    useAiAssistantStore.getState().reset()
    history.replaceState(null, '', previous)
    if (previousValue === null) {
      sessionStorage.removeItem(key)
    } else {
      sessionStorage.setItem(key, previousValue)
    }
  })
  render()
  return { render, key }
}

async function openDictDraft() {
  await button('字典助手').click()
  await button('开始查找').click()
  await expect.element(page.getByRole('textbox', { name: '字典编码' })).toBeDisabled()
}

async function openNoticeDraft(
  runId: string,
  operationId: string,
  fields: { title: string; content: string },
) {
  await expect.element(button('新建公告')).toBeVisible()
  const store = useAiAssistantStore.getState()
  store.setOpen(true)
  const task = captureFormRun(store.threadKey, '/system/notices')
  assert.isDefined(task)
  task.receive({
    ...task.view,
    pathname: '/system/notices',
    runId,
    fields,
    expiresAt: future,
    operationId,
  })
  await expect.element(page.getByRole('textbox', { name: '公告标题' })).toHaveValue(fields.title)
}

test('提交中字典页隐藏，迟到错误后再次保存不再发送新增，过期和零额度仍能键盘查账', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const attemptId = crypto.randomUUID()
  const code = 'proof_status'
  const saves: unknown[] = []
  const receipts: unknown[] = []
  const gate = Promise.withResolvers<void>()
  const { key } = await mount('/system/dicts', async (path, data) => {
    if (path.endsWith('/dicts/create')) {
      saves.push(data)
      await gate.promise
      throw new TypeError('Failed to fetch')
    }
    const view = { runId, tabId: data.tabId, viewVersion: data.viewVersion }
    if (path.endsWith('/ai/startRun')) {
      return ok({
        ...view,
        version: 1,
        callId: operationId,
        expiresAt: future,
        action: { type: 'draft', code, name: '核对状态' },
        progress: { goalVersion: 1, remainingReads: 4, saves: [], operationId },
      })
    }
    const receipt = data.receipt as { type: string }
    receipts.push(receipt.type)
    const waiting = receipt.type === 'drafted'
    const checked = receipt.type === 'reconcile'
    return ok({
      ...view,
      version: Number(data.version) + 1,
      callId: waiting ? attemptId : crypto.randomUUID(),
      expiresAt: waiting ? future : expired,
      action: waiting
        ? { type: 'awaitSave', code }
        : { type: 'done', result: checked ? 'verified' : 'unverified', code },
      progress: {
        goalVersion: 1,
        remainingReads: 0,
        operationId: waiting ? operationId : undefined,
        saves: waiting
          ? []
          : [{ attemptId, code, goalVersion: 1, status: checked ? 'verified' : 'unknown' }],
      },
    })
  })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  onTestFinished(() => hidden.mockRestore())
  await openDictDraft()
  const save = button('保存')
  await save.click()
  await expect.poll(() => saves.length).toBe(1)
  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  gate.resolve()
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await expect.element(button('取消')).toBeEnabled()
  await expect.element(page.getByRole('textbox', { name: '字典编码' })).toBeDisabled()
  if (!save.element().hasAttribute('disabled')) {
    await save.click()
  }
  await button('取消').click()
  expect(saves).toMatchObject([{ code, operationId }])
  expect(sessionStorage.getItem(key)).not.toContain(code)
  const task = button('待核对保存')
  await expect.element(task).toBeVisible()
  task.element().focus()
  await userEvent.keyboard('{Enter}')
  const check = button('查询保存结果')
  await expect.element(check).toBeEnabled()
  check.element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(button('字典助手')).toBeVisible()
  expect(receipts).toContain('resume')
  expect(receipts.at(-1)).toBe('reconcile')
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(saves).toHaveLength(1)
})

test('公告预填提交超时后关闭及重新挂载只核对原操作，不重建也不登记取消', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const fields = { title: '操作号测试', content: '正文不进入浏览器存储' }
  const receipts: string[] = []
  const saves: unknown[] = []
  let committed = false
  const { key, render } = await mount('/system/notices', async (path, data) => {
    if (path.endsWith('/notices/create')) {
      saves.push(data)
      throw new TypeError('Failed to fetch')
    }
    const receipt = data.receipt as { type: string }
    receipts.push(receipt.type)
    return ok({
      result: receipt.type === 'submitting' ? 'submitting' : committed ? 'verified' : 'unverified',
    })
  })
  await openNoticeDraft(runId, operationId, fields)
  const save = button('保存草稿')
  await expect.element(page.getByRole('textbox', { name: '公告标题' })).toHaveValue(fields.title)
  await save.click()
  await expect.poll(() => saves.length).toBe(1)
  expect(saves).toMatchObject([{ ...fields, publishNow: false, operationId, runId }])
  expect(receipts[0]).toBe('submitting')
  await expect.element(save).toBeDisabled()
  const stored = sessionStorage.getItem(key)
  expect(stored).toContain(operationId)
  expect(stored).not.toContain(fields.content)
  expect(stored).not.toContain(fields.title)
  await button('关闭并保留查账').click()
  await expect.element(button('查询草稿保存结果')).toBeVisible()
  render()
  await expect.poll(() => receipts).toContain('resume')
  await expect.element(button('查询草稿保存结果')).toBeEnabled()
  committed = true
  button('查询草稿保存结果').element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
  await expect.element(button('查询草稿保存结果')).not.toBeInTheDocument()
  expect(receipts).not.toContain('cancelled')
  expect(saves).toHaveLength(1)
})

test('字典人工提交早于预填回执，两个登记完成前不新增，最终请求与确认范围一致', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const attemptId = crypto.randomUUID()
  const submitId = crypto.randomUUID()
  const id = crypto.randomUUID()
  const code = 'approval_status'
  const draft = Promise.withResolvers<void>()
  const confirmed = Promise.withResolvers<void>()
  const sequence: string[] = []
  const saves: Record<string, unknown>[] = []
  let frozen: unknown
  const { key } = await mount('/system/dicts', async (path, data) => {
    if (path.endsWith('/dicts/create')) {
      sequence.push('create')
      saves.push(data)
      return ok({ ...data, id, updatedAt: future, createdAt: future })
    }
    const view = { runId, tabId: data.tabId, viewVersion: data.viewVersion, expiresAt: future }
    const progress = {
      goalVersion: 1,
      remainingReads: 7,
      saves: [],
      confirmSave: true,
      operationId,
    }
    if (path.endsWith('/ai/startRun')) {
      return ok({
        ...view,
        progress,
        version: 1,
        callId: operationId,
        action: { type: 'draft', code, name: '原名' },
      })
    }
    const receipt = data.receipt as { type: string; values?: unknown }
    sequence.push(receipt.type)
    const waiting = { ...view, progress, action: { type: 'awaitSave', code } }
    const save = { attemptId, goalVersion: 1, code, status: 'unknown' }
    if (receipt.type === 'drafted') {
      await draft.promise
      return ok({ ...waiting, version: 2, callId: attemptId })
    }
    if (receipt.type === 'submitting') {
      frozen = receipt
      await confirmed.promise
      return ok({
        ...waiting,
        progress: { ...progress, saves: [save] },
        version: 3,
        callId: submitId,
      })
    }
    return ok({
      ...view,
      version: 4,
      callId: crypto.randomUUID(),
      progress: { goalVersion: 1, remainingReads: 7, saves: [{ ...save, status: 'verified' }] },
      action: { type: 'done', code, result: 'verified' },
    })
  })
  await openDictDraft()
  await page.getByRole('textbox', { name: '字典名称' }).fill('手工改写')
  await button('保存').click()
  await expect.poll(() => sequence).toEqual(['drafted'])
  await expect.element(button('保存')).toBeDisabled()
  expect(saves).toHaveLength(0)
  draft.resolve()
  await expect.poll(() => sequence).toEqual(['drafted', 'submitting'])
  expect(saves).toHaveLength(0)
  expect(sessionStorage.getItem(key)).toContain(operationId)
  expect(sessionStorage.getItem(key)).not.toContain('手工改写')
  expect(sessionStorage.getItem(key)).not.toContain(code)
  confirmed.resolve()
  await expect.poll(() => sequence).toEqual(['drafted', 'submitting', 'create', 'saved'])
  expect(saves).toMatchObject([{ runId, operationId, code, name: '手工改写' }])
  const { runId: _, operationId: __, ...values } = saves[0]!
  expect(frozen).toEqual({ type: 'submitting', operationId, values })
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
})

test('公告登记回包丢失时不新增，查账后须再次确认才可人工结束跟踪', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const fields = { title: '核对登记', content: '正文' }
  const events: unknown[] = []
  const creates: unknown[] = []
  const { key } = await mount('/system/notices', async (path, data) => {
    if (path.endsWith('/notices/create')) {
      creates.push(data)
      return ok({ id: crypto.randomUUID(), ...data })
    }
    const receipt = data.receipt as { type: string }
    events.push(receipt)
    if (receipt.type === 'submitting') {
      throw new TypeError('Failed to fetch')
    }
    return ok({ result: receipt.type === 'closeUnverified' ? 'closed' : 'unverified' })
  })
  await openNoticeDraft(runId, operationId, fields)
  await expect.element(page.getByRole('textbox', { name: '公告标题' })).toHaveValue(fields.title)
  await button('保存草稿').click()
  await expect.element(button('关闭并保留查账')).toBeEnabled()
  expect(events).toMatchObject([
    { type: 'submitting', operationId, values: { ...fields, publishNow: false } },
  ])
  await button('关闭并保留查账').click()
  await expect.element(button('结束跟踪')).not.toBeInTheDocument()
  await button('查询草稿保存结果').click()
  await button('结束跟踪').click()
  await expect.element(button('确认结束跟踪')).toBeVisible()
  expect(events).toHaveLength(2)
  expect(sessionStorage.getItem(key)).toContain(operationId)
  button('确认结束跟踪').element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
  expect(events.at(-1)).toEqual({ type: 'closeUnverified', operationId, checked: true })
  expect(creates).toHaveLength(0)
})

test.each(['/system/dicts', '/system/notices'] as const)(
  '%s 无法存储操作定位时不登记也不发送业务写入',
  async (pathname) => {
    const operationId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const code = 'storage_status'
    const fields = { title: '不可用的会话存储', content: '只留在当前表单' }
    const calls: string[] = []
    const { key } = await mount(pathname, async (path, data) => {
      const view = { runId, tabId: data.tabId, viewVersion: data.viewVersion, expiresAt: future }
      const progress = {
        goalVersion: 1,
        remainingReads: 7,
        operationId,
        confirmSave: true,
        saves: [],
      }
      if (path.endsWith('/ai/startRun')) {
        return ok({
          ...view,
          version: 1,
          callId: operationId,
          progress,
          action: { type: 'draft', code, name: '存储状态' },
        })
      }
      const receipt = data.receipt as { type: string } | undefined
      if (receipt?.type === 'drafted') {
        return ok({
          ...view,
          version: 2,
          callId: crypto.randomUUID(),
          progress,
          action: { type: 'awaitSave', code },
        })
      }
      calls.push(receipt?.type ?? path)
      return ok({ result: 'unverified' })
    })
    if (pathname === '/system/dicts') {
      await openDictDraft()
    } else {
      await openNoticeDraft(runId, operationId, fields)
    }
    const local = Storage.prototype.setItem.bind(localStorage)
    const session = Storage.prototype.setItem.bind(sessionStorage)
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      if (name === key) {
        throw new DOMException('存储空间不足', 'QuotaExceededError')
      }
      const write = this === sessionStorage ? session : local
      write(name, value)
    })
    onTestFinished(() => blocked.mockRestore())
    const save = button(pathname === '/system/dicts' ? '保存' : '保存草稿')
    await save.click()
    await expect.poll(() => blocked.mock.calls.some(([name]) => name === key)).toBe(true)
    await expect.element(save).toBeEnabled()
    expect(calls).toEqual([])
  },
)

test('公告登记未送达，等待时保留定位，核实到期未登记后才能重新交接', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const fields = { title: '等待登记', content: '不重复创建' }
  const events: string[] = []
  let sealed = false
  const { key, render } = await mount('/system/notices', async (path, data) => {
    if (path.endsWith('/notices/create')) {
      events.push('create')
      return ok({ ...data, id: crypto.randomUUID() })
    }
    const { type } = data.receipt as { type: string }
    events.push(type)
    if (type === 'submitting') {
      throw new TypeError('Failed to fetch')
    }
    expect(data.operationId).toBe(operationId)
    expect(data.runId).toBe(runId)
    return ok({ result: sealed ? 'notSubmitted' : 'waiting' })
  })
  await openNoticeDraft(runId, operationId, fields)
  await button('保存草稿').click()
  await button('关闭并保留查账').click()
  await button('查询草稿保存结果').click()
  await expect.poll(() => events).toEqual(['submitting', 'resume'])
  await expect.element(button('查询草稿保存结果')).toBeEnabled()
  expect(sessionStorage.getItem(key)).toContain(operationId)
  expect(
    captureFormRun(useAiAssistantStore.getState().threadKey, '/system/notices'),
  ).toBeUndefined()
  await expect.element(button('结束跟踪')).not.toBeInTheDocument()
  sealed = true
  render()
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
  await expect.element(button('查询草稿保存结果')).not.toBeInTheDocument()
  await openNoticeDraft(crypto.randomUUID(), crypto.randomUUID(), { ...fields, title: '新的交接' })
  expect(events).toEqual(['submitting', 'resume', 'resume'])
})

test('字典任务要求资料时，不能在助手中跳过原文核对', async () => {
  const receipts: string[] = []
  const starts: { path: string; data: unknown }[] = []
  const runId = crypto.randomUUID()
  const { key } = await mount('/system/dicts', async (path, data) => {
    const view = { runId, tabId: data.tabId, viewVersion: data.viewVersion, expiresAt: future }
    const receipt = data.receipt as { type: string } | undefined
    if (receipt) {
      receipts.push(receipt.type)
    } else {
      starts.push({ path, data })
    }
    return ok({
      ...view,
      callId: crypto.randomUUID(),
      version: Number(data.version ?? 0) + 1,
      progress: {
        goalVersion: 1,
        remainingReads: 8,
        remainingReferences: 5,
        referenceRequired: true,
        saves: [],
      },
      action:
        receipt?.type === 'cancelled'
          ? { type: 'done', result: 'cancelled' }
          : {
              type: 'reference',
              code: 'shipment_step',
              name: '配送进度',
              status: receipt ? 'conflict' : 'pending',
            },
    })
  })
  await button('字典助手').click()
  await page
    .getByRole('textbox', { name: '要查哪个字典？' })
    .fill('配送进度（shipment_step），先核对编码规范，没有就填好表单')
  await button('开始查找').click()
  await expect.element(page.getByText('资料相互矛盾，请先核实适用条件。')).toBeVisible()
  expect(starts).toHaveLength(1)
  expect(starts[0]?.path.endsWith('/ai/startRun')).toBe(true)
  expect(starts[0]?.data).not.toHaveProperty('requireReference')
  await expect.element(button('取消资料核对')).not.toBeInTheDocument()
  await expect.element(button('确认跳过并继续')).not.toBeInTheDocument()
  await expect.element(button('重新查阅资料')).toBeEnabled()
  await button('停止核对').click()
  await expect.poll(() => receipts).toEqual(['inspectReference', 'cancelled'])
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
})

test('字典提交前资料换版，不发新增也不把未登记的操作留作待查账', async () => {
  const operationId = crypto.randomUUID()
  const runId = crypto.randomUUID()
  const code = 'review_status'
  const events: string[] = []
  const { key } = await mount('/system/dicts', async (path, data) => {
    const view = { runId, tabId: data.tabId, viewVersion: data.viewVersion, expiresAt: future }
    const progress = { goalVersion: 1, remainingReads: 7, saves: [], referenceRequired: true }
    const receipt = data.receipt as { type: string } | undefined
    if (path.endsWith('/dicts/create')) {
      events.push('create')
      return ok({ ...data, id: crypto.randomUUID() })
    }
    const action = { code, name: '资料状态' }
    if (!receipt) {
      return ok({
        ...view,
        version: 1,
        callId: operationId,
        action: { ...action, type: 'draft' },
        progress: { ...progress, operationId, confirmSave: true },
      })
    }
    events.push(receipt.type)
    const next = { ...view, version: Number(data.version) + 1, callId: crypto.randomUUID() }
    if (receipt.type === 'drafted') {
      return ok({
        ...next,
        action: { type: 'awaitSave', code },
        progress: { ...progress, operationId, confirmSave: true },
      })
    }
    return ok({
      ...next,
      progress,
      action:
        receipt.type === 'submitting'
          ? { ...action, type: 'reference', status: 'stale' }
          : { type: 'done', result: 'cancelled' },
    })
  })
  await openDictDraft()
  await button('保存').click()
  await expect.element(page.getByText(/提交前未能核实原资料/)).toBeVisible()
  await expect.element(page.getByRole('textbox', { name: '字典编码' })).toBeDisabled()
  await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
  await button('保存').click()
  await expect.element(page.getByRole('textbox', { name: '字典编码' })).toBeDisabled()
  expect(events).toEqual(['drafted', 'submitting', 'cancelled'])
  await button('取消').click()
  await expect.element(button('字典助手')).toBeVisible()
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(events).toEqual(['drafted', 'submitting', 'cancelled'])
})

test.runIf(documentReadPermissions.length)(
  '公告先展示当轮依据，确认后才预填，提交前换版不发送新增',
  async () => {
    const operationId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const ref = 'private-notice-locator'
    const fields = { title: '核验后才能预填', content: '待保存内容' }
    const receipts: unknown[] = []
    const saves: unknown[] = []
    const { key } = await mount('/system/notices', async (path, data) => {
      if (path.endsWith('/readEvidence')) {
        return ok({
          ref,
          source: 'document',
          revision: 'r1',
          title: '草稿规则',
          text: '保存公告草稿前须核实受众。',
          locations: [{ kind: 'record', label: '核对条款' }],
          precision: 'exact',
          reviewRequired: false,
        })
      }
      if (path.endsWith('/notices/create')) {
        saves.push(data)
      }
      receipts.push(data.receipt)
      return ok({ result: 'blocked' })
    })
    await expect.element(button('新建公告')).toBeVisible()
    const store = useAiAssistantStore.getState()
    store.setOpen(true)
    const task = captureFormRun(store.threadKey, '/system/notices')
    assert.isDefined(task)
    task.receive({
      ...task.view,
      pathname: '/system/notices',
      runId,
      fields,
      operationId,
      expiresAt: future,
      transientReferences: [ref],
    })
    await expect.element(page.getByText('保存公告草稿前须核实受众。')).toBeVisible()
    const title = page.getByRole('textbox', { name: '公告标题' })
    await expect.element(title).not.toBeInTheDocument()
    expect(sessionStorage.getItem(key)).toBeNull()
    await button('已核对原文，继续').click()
    await expect.element(title).toHaveValue(fields.title)
    await button('保存草稿').click()
    await expect
      .poll(() => receipts[0])
      .toMatchObject({ type: 'submitting', operationId, confirmedReference: true, values: fields })
    await expect.poll(() => sessionStorage.getItem(key)).toBeNull()
    expect(JSON.stringify(receipts)).not.toContain(ref)
    expect(saves).toHaveLength(0)
  },
)
