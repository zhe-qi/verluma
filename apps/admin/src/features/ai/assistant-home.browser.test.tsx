import '@/styles/index.css'

import { AiAssistantHome } from '@/app/modules/ai.gen'
import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ThemeProvider } from '@/context/theme-provider'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { Activity, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { createWorkbenchPreset } from '@verluma/contract'

import { navigateToAiPage } from './navigation'

vi.mock('@/app/events/sse', () => ({ useAdminSseStream: () => {} }))

const conversationId = '0195b4e2-0000-7000-8000-000000000001'
const requestId = '0195b4e2-0000-7000-8000-000000000002'
const executionId = '0195b4e2-0000-7000-8000-000000000003'
const receipt = {
  requestId,
  versionId: '0195b4e2-0000-7000-8000-000000000004',
  sourceVersionId: null,
  title: '我的工作台',
  revision: 3,
  selected: true,
}
const profile: AdminAuthProfile = {
  id: 'home-test',
  name: '测试账号',
  username: 'test',
  avatarUrl: null,
  departmentName: null,
  permissions: ['ai:use'],
  roles: [],
  isSuperAdmin: false,
  mustChangePassword: false,
  twoFactorEnabled: false,
}
const prompt = () => page.getByRole('textbox', { name: m.ai_prompt() })
const button = (name: string) => page.getByRole('button', { name, exact: true })
const ok = (json: unknown) => Response.json({ json })

async function mount({ approval = false, failFirstChat = false, task = false } = {}) {
  const auth = useAuthStore.getState().auth
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  const modelId = 'stub'
  client.setQueryData(orpc.ai.listModels.queryKey(), [
    {
      id: modelId,
      label: '测试模型',
      providerName: '测试',
      supportsReasoning: false,
      isDefault: true,
      supportsTools: true,
    },
  ])
  const store = useAiAssistantStore.getState()
  useAuthStore.setState({
    auth: { ...auth, user: task ? { ...profile, permissions: ['ai:use', 'ai:mutate'] } : profile },
  })
  store.selectConversation(approval || task ? conversationId : null)
  let showHome: (visible: boolean) => void
  function Probe() {
    const [home, setHome] = useState(true)
    showHome = setHome
    return (
      <Activity mode={home ? 'visible' : 'hidden'}>
        <AiAssistantHome />
      </Activity>
    )
  }
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/ai-agent'] }),
    routeTree: createRootRoute({
      component: () => (
        <AuthenticatedLayout>
          <Probe />
        </AuthenticatedLayout>
      ),
    }),
  })
  const chatCalls: unknown[] = []
  const approvalLookups: string[][] = []
  const restoreCalls: unknown[] = []
  const saveCalls: unknown[] = []
  const lookups: unknown[] = []
  let stream: ReadableStreamDefaultController<string>
  let signal: AbortSignal | null | undefined
  let hold: Promise<Response> | null = null
  let historyHold: Promise<void> | undefined
  let historyReads = 0
  const taskCalls: unknown[] = []
  const taskChecks: unknown[] = []
  let taskPreferences: unknown
  const taskSource = {
    id: executionId,
    role: 'user',
    sequence: 1,
    content: { visibility: 'visible', parts: [{ type: 'text', text: '上一轮用户消息' }] },
    toolCards: [],
  }
  let history: unknown[] = task ? [taskSource] : []
  const frame = (data: unknown) => stream.enqueue('data: ' + JSON.stringify(data) + '\n\n')
  const pending = {
    visibility: 'current',
    notice: '当前可见结果',
    conversationId,
    executionId,
    toolName: 'setUserStatus',
    riskTier: 'write',
    approvalStatus: 'pending',
    executionStatus: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    args: {},
    result: null,
  }
  const nativeFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const payload = () => JSON.parse(typeof init?.body === 'string' ? init.body : '')
    if (url.endsWith('/api/ai/chat')) {
      chatCalls.push(payload())
      if (failFirstChat && chatCalls.length === 1) {
        throw new TypeError('Failed to fetch')
      }
      signal = init?.signal
      return new Response(
        new ReadableStream<string>({
          start(controller) {
            stream = controller
            frame({
              type: 'data-session',
              transient: true,
              data: { conversationId, title: '会话', status: 'active' },
            })
            frame({ type: 'start', messageId: requestId })
            frame({ type: 'text-start', id: 'text' })
            frame({ type: 'text-delta', id: 'text', delta: '处理中间结果' })
          },
        }).pipeThrough(new TextEncoderStream()),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (url.endsWith('/ai/setTaskPreferences')) {
      const input = payload().json
      taskCalls.push(input)
      const pointer = {
        messageId: input.messageId,
        version: input.version + 1,
        callId: crypto.randomUUID(),
      }
      taskPreferences = {
        pointer,
        preferences: input.preferences,
        expiresAt: '2099-01-01T00:00:00Z',
      }
      return ok(pointer)
    }
    if (url.endsWith('/ai/reconcileProposal')) {
      taskChecks.push(payload().json)
      return ok({ status: 'unknown' })
    }
    if (url.endsWith('/ai/getConversation')) {
      const ids = payload().json.approvalExecutionIds
      if (ids) {
        approvalLookups.push(ids)
      }
      return (
        hold ??
        ok({
          title: '会话',
          modelId,
          taskPreferences,
          status: 'active',
          pendingApprovals: approval && !chatCalls.length ? [pending] : [],
          approvalOutcomes: [],
        })
      )
    }
    if (url.endsWith('/ai/listMessages')) {
      historyReads += 1
      await historyHold
      return ok({ items: history, nextCursor: null, hasMore: false })
    }
    if (url.endsWith('/ai/listModels')) {
      return ok([])
    }
    if (url.endsWith('/ai/listConversations')) {
      return ok({ items: [], pagination: { page: 1, totalPages: 1 } })
    }
    if (url.endsWith('/dashboard/saveWorkbench')) {
      saveCalls.push(payload().json)
      return ok({ ...receipt, revision: 4, requestId: executionId, selected: false })
    }
    if (url.endsWith('/dashboard/selectWorkbench')) {
      restoreCalls.push(payload().json)
      return ok({})
    }
    if (url.endsWith('/dashboard/workbenchReceipt')) {
      lookups.push(payload().json)
      return ok(receipt)
    }
    return nativeFetch(input, init)
  })
  onTestFinished(() => {
    root.unmount()
    host.remove()
    client.clear()
    vi.unstubAllGlobals()
    store.reset()
    useAuthStore.setState({ auth })
  })
  await Promise.all([router.load(), import('./assistant-thread')])
  root.render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  await expect.element(prompt()).toBeEnabled()
  return {
    client,
    host,
    store,
    chatCalls,
    taskCalls,
    taskChecks,
    pending,
    approvalLookups,
    restoreCalls,
    saveCalls,
    lookups,
    historyReads: () => historyReads,
    holdHistory: (value: Promise<void>) => {
      historyHold = value
    },
    aborted: () => signal?.aborted,
    router,
    goToDashboard: async () => {
      await navigateToAiPage(router.navigate, { pathname: '/dashboard' })
      flushSync(() => showHome(false))
    },
    move: (home: boolean) => flushSync(() => showHome(home)),
    holdDetail: (value: Promise<Response>) => {
      hold = value
    },
    event: (name: string, data: unknown) => frame({ type: 'data-' + name, transient: true, data }),
    finish: (cards: unknown[] = [], text = '处理完成', preview = false) => {
      history = [
        {
          id: requestId,
          ...(preview && { cachePreview: true }),
          role: 'assistant',
          sequence: 1,
          content: { visibility: 'visible', parts: [{ type: 'text', text }] },
          toolCards: cards,
        },
      ]
      frame({ type: 'text-end', id: 'text' })
      frame({ type: 'finish' })
      stream.enqueue('data: [DONE]\n\n')
      stream.close()
    },
    disconnect: () => stream.error(new TypeError('模拟断网')),
  }
}

test('窄屏任务偏好可核对、纠正或撤销，查无原提案不重提，发送仅含版本指针', async () => {
  await page.viewport(360, 740)
  onTestFinished(() => page.viewport(1024, 720))
  const app = await mount({ task: true })
  const settings = button(m.ai_task_settings())
  const active = button(m.ai_task_active())
  await expect.element(settings).toBeVisible()
  ;(settings.element() as HTMLButtonElement).focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText(m.ai_task_scope())).toBeVisible()
  const panel = page
    .getByText(m.ai_task_scope())
    .element()
    .closest('[data-slot="popover-content"]')!
  expect(panel.getBoundingClientRect().left).toBeGreaterThanOrEqual(0)
  expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth)
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth)
  await button(m.ai_task_check()).click()
  await expect.element(page.getByText(m.ai_task_check_unknown())).toBeVisible()
  expect(app.taskChecks).toEqual([{ conversationId, messageId: executionId }])
  expect(app.chatCalls).toHaveLength(0)
  await button(m.ai_task_apply()).click()
  await expect.element(active).toBeEnabled()
  expect(app.taskCalls[0]).toEqual({
    conversationId,
    messageId: executionId,
    version: 0,
    preferences: { style: 'brief', answerOnly: true },
  })
  await active.click()
  await page.getByRole('radio', { name: m.ai_task_steps() }).click()
  await button(m.ai_task_apply()).click()
  await expect.poll(() => app.taskCalls.length).toBe(2)
  await expect.element(active).toBeEnabled()
  expect(app.taskCalls[1]).toMatchObject({ version: 1, preferences: { style: 'steps' } })
  await active.click()
  await button(m.ai_task_revoke()).click()
  await expect.element(settings).toBeEnabled()
  expect(app.taskCalls[2]).toMatchObject({ version: 2, preferences: null })
  await settings.click()
  await button(m.ai_task_apply()).click()
  await expect.element(active).toBeEnabled()
  await prompt().fill('继续说明')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  expect(app.chatCalls).toHaveLength(1)
  expect(app.chatCalls[0]).toMatchObject({
    taskPreferences: { messageId: executionId, version: 4, callId: expect.any(String) },
  })
  expect(JSON.stringify(app.chatCalls)).not.toContain('answerOnly')
  app.finish()
})

test('离开空白新对话不弹出助手，清空草稿后也不弹出', async () => {
  const app = await mount()
  app.move(false)
  expect(useAiAssistantStore.getState().open).toBe(false)
  app.move(true)
  await prompt().fill('临时草稿')
  await prompt().fill('   ')
  app.move(false)
  expect(useAiAssistantStore.getState().open).toBe(false)
})

test('发送失败恢复草稿，首次发送和重试均由模型选择工具', async () => {
  const app = await mount({ failFirstChat: true })
  const text = '帮我筛选启用的用户'
  await prompt().fill(text)
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByRole('alert')).toBeVisible()
  await expect.element(prompt()).toHaveValue(text)
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  expect(app.chatCalls).toHaveLength(2)
  for (const call of app.chatCalls) {
    expect(call).not.toHaveProperty('answerOnly')
  }
  app.finish()
  await expect.element(page.getByText('处理完成')).toBeVisible()
})

test('对话页组合输入不发送，快捷入口聚焦，Activity 交接只保留一个会话、一个输入框和一个流', async () => {
  const app = await mount()
  const input = prompt()
  await input.fill('组合输入中')
  input
    .element()
    .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', isComposing: true }))
  expect(app.chatCalls).toHaveLength(0)
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  await prompt().fill('下一条草稿')
  await app.goToDashboard()
  expect(app.host.querySelector('[data-ai-mode="docked"]')).toBeVisible()
  expect(prompt().elements()).toHaveLength(1)
  await expect.element(prompt()).toHaveValue('下一条草稿')
  app.move(true)
  expect(app.host.querySelector('[data-ai-mode="home"]')).toBeVisible()
  await expect.element(prompt()).toHaveValue('下一条草稿')
  await app.goToDashboard()
  await button(m.common_close()).click()
  expect(app.aborted()).toBe(false)
  expect(app.host).not.toHaveTextContent('处理中间结果')
  app.move(true)
  app.store.show()
  await expect.element(prompt()).toHaveFocus()
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.finish()
  await expect.element(page.getByText('处理完成')).toBeVisible()
  expect(app.chatCalls).toHaveLength(1)
  expect(useAiAssistantStore.getState().activeConversationId).toBe(conversationId)
})

test('切回对话页并行核验详情和消息，详情返回前隐藏未标记的聊天', async () => {
  const app = await mount()
  await prompt().fill('测试切换')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.finish()
  await expect.element(page.getByText('处理完成')).toBeVisible()
  app.move(false)
  const reads = app.historyReads()
  const gate = Promise.withResolvers<Response>()
  app.holdDetail(gate.promise)
  app.move(true)
  await expect.poll(app.historyReads).toBeGreaterThan(reads)
  await expect.poll(() => app.client.isFetching({ queryKey: orpc.ai.listMessages.key() })).toBe(0)
  expect(app.host.textContent).not.toContain('处理完成')
  gate.resolve(
    ok({
      title: '会话',
      modelId: 'stub',
      status: 'active',
      pendingApprovals: [],
      approvalOutcomes: [],
    }),
  )
  await expect.element(page.getByText('处理完成')).toBeVisible()
  expect(app.historyReads()).toBe(reads + 1)
})

test('切回时立即展示普通聊天，复核前禁止发送，详情拒绝后清除预览', async () => {
  const app = await mount()
  await prompt().fill('普通对话')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.finish([], '普通回复', true)
  await expect.element(page.getByText('普通回复')).toBeVisible()
  app.move(false)
  const detail = Promise.withResolvers<Response>()
  const history = Promise.withResolvers<void>()
  app.holdDetail(detail.promise)
  app.holdHistory(history.promise)
  app.move(true)
  expect(app.host.textContent).toContain('普通回复')
  expect(app.host.textContent).not.toContain(m.common_loading())
  await expect.element(prompt()).toBeDisabled()
  detail.resolve(
    Response.json(
      { json: { code: 'NOT_FOUND', status: 404, message: '会话不存在' } },
      { status: 404 },
    ),
  )
  await expect.element(button(m.ai_load_failed())).toBeVisible()
  expect(app.host.textContent).not.toContain('普通回复')
  history.resolve()
})

test('切回长对话后恢复阅读位置', async () => {
  const app = await mount()
  // 测试直接挂载页面，补上路由容器提供的高度约束。
  const style = document.createElement('style')
  style.textContent =
    '[data-ai-mode="home"] [data-slot="ai-conversation-scroll"] { max-height: 320px }'
  app.host.append(style)
  await prompt().fill('长回复')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.finish([], '长回复内容。'.repeat(500), true)
  const viewport = () =>
    app.host.querySelector<HTMLElement>(
      '[data-ai-mode="home"] [data-slot="ai-conversation-scroll"]',
    )!
  await expect.poll(() => viewport().scrollHeight - viewport().clientHeight).toBeGreaterThan(500)
  viewport().dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
  viewport().scrollTop = 320
  await new Promise(requestAnimationFrame)
  expect(viewport().scrollTop).toBe(320)
  app.move(false)
  app.move(true)
  await expect.element(prompt()).toBeEnabled()
  await expect.poll(() => viewport().scrollTop).toBeCloseTo(320, 0)
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
  expect(viewport().scrollTop).toBeCloseTo(320, 0)
})

test('生成中收起再展开先核权，详情拒绝时不可闪回旧内容', async () => {
  const app = await mount()
  await prompt().fill('仅本轮')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  await app.goToDashboard()
  await button(m.common_close()).click()
  const gate = Promise.withResolvers<Response>()
  app.holdDetail(gate.promise)
  app.move(true)
  expect(app.host).not.toHaveTextContent('处理中间结果')
  gate.resolve(
    Response.json(
      { json: { code: 'NOT_FOUND', status: 404, message: '会话不存在' } },
      { status: 404 },
    ),
  )
  await expect.element(button(m.ai_load_failed())).toBeVisible()
  expect(app.host).not.toHaveTextContent('处理中间结果')
  app.finish()
})

test.each(['撤权', '换号'])('%s中止流、丢弃回执且迟到查询不能填回缓存', async (mode) => {
  const app = await mount()
  const gate = Promise.withResolvers<Response>()
  app.holdDetail(gate.promise)
  await prompt().fill('开始任务')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  const key = orpc.dashboard.workbench.queryKey()
  app.client.setQueryData(key, {
    ...receipt,
    createdAt: null,
    definition: createWorkbenchPreset({ audit: false, ops: false }),
    readOnly: false,
    presetRevision: 'p1',
  })
  const user: AdminAuthProfile =
    mode === '撤权' ? { ...profile, permissions: [] } : { ...profile, id: 'another' }
  flushSync(() => useAuthStore.setState(({ auth }) => ({ auth: { ...auth, user } })))
  await expect.poll(app.aborted).toBe(true)
  expect(app.client.getQueryData(key)).toBeUndefined()
  expect(useAiAssistantStore.getState().activeConversationId).toBeNull()
  expect(app.client.getQueriesData({ queryKey: orpc.ai.key() }).length === 0).toBe(mode === '撤权')
  gate.resolve(ok({ title: '延迟返回', status: 'active', pendingApprovals: [] }))
  await expect.poll(() => app.client.isFetching({ queryKey: orpc.ai.key() })).toBe(0)
  expect(
    app.client.getQueryData(orpc.ai.getConversation.queryKey({ input: { id: conversationId } })),
  ).toBeUndefined()
  expect(app.host).not.toHaveTextContent('处理中间结果')
  expect(app.host).not.toHaveTextContent('延迟返回')
  expect(app.host).not.toHaveTextContent(receipt.title)
})

test('待审批、提交中、续写失败交接均不重复执行', async () => {
  const app = await mount({ approval: true })
  app.store.show()
  await expect.element(button(m.ai_approval_reject())).toBeEnabled()
  await app.goToDashboard()
  await button(m.ai_approval_reject()).click()
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.move(true)
  app.event('execution', {
    conversationId,
    executionId,
    toolName: 'setUserStatus',
    approvalStatus: 'rejected',
    executionStatus: 'cancelled',
    resultSummary: null,
  })
  app.event('continuation', { message: '审批已提交，模型续写失败' })
  await expect.element(page.getByText(m.ai_continuation_failed())).toBeVisible()
  app.finish([{ ...app.pending, approvalStatus: 'rejected', executionStatus: 'cancelled' }])
  await expect.element(page.getByText('处理完成')).toBeVisible()
  // 历史已带回终态，不再单独请求这张执行单。
  expect(app.approvalLookups).toEqual([])
  expect(useAiAssistantStore.getState().observedApprovals[conversationId]).toEqual([])
  await app.goToDashboard()
  await expect.element(page.getByText(m.ai_continuation_failed())).toBeVisible()
  expect(app.chatCalls).toEqual([
    expect.objectContaining({ trigger: 'reject-tool', conversationId, executionId }),
  ])
})

async function preview() {
  const app = await mount()
  await prompt().fill('把这一项添加到首页')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  const definition = createWorkbenchPreset({ audit: false, ops: false })
  app.event('workbench-preview', { requestId, definition })
  await expect.element(page.getByText(m.ai_workbench_preview())).toBeVisible()
  expect(useAiAssistantStore.getState().workbenchPreview).toEqual(definition)
  await app.goToDashboard()
  return app
}

test('点击对话回执的查看工作台后，概览看板接续同一对话', async () => {
  const app = await mount()
  await prompt().fill('调整看板')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  app.event('workbench-receipt', receipt)
  await button(m.ai_workbench_view()).click()
  await expect.poll(() => app.router.state.location.pathname).toBe('/dashboard')
  app.move(false)
  expect(app.host.querySelector('[data-ai-mode="docked"]')).toBeVisible()
  await expect.element(page.getByText('处理中间结果')).toBeVisible()
  expect(app.chatCalls).toHaveLength(1)
})

test('预览与回放展示同一回执，恢复上版绑定提交修订号', async () => {
  const app = await preview()
  app.event('workbench-receipt', receipt)
  await expect.element(button(m.ai_workbench_view())).toBeVisible()
  app.finish([
    {
      visibility: 'current',
      notice: '当前可见结果',
      toolName: 'editWorkbench',
      executionId,
      executionStatus: 'succeeded',
      result: receipt,
    },
  ])
  await expect.element(page.getByText('处理完成')).toBeVisible()
  await expect.element(button(m.ai_workbench_view())).toBeVisible()
  expect(button(m.ai_workbench_view()).elements()).toHaveLength(1)
  expect(useAiAssistantStore.getState().workbenchPreview).toBeNull()
  await button(m.ai_workbench_restore()).click()
  await expect.element(button(m.ai_workbench_restored())).toBeVisible()
  expect(app.restoreCalls).toEqual([{ versionId: null, revision: 3 }])
  expect(app.chatCalls).toHaveLength(1)
})

test('丢失提交回执时只查询原请求，不重建版本', async () => {
  const app = await preview()
  app.disconnect()
  await expect.poll(() => app.lookups).toEqual([{ requestId }])

  await expect.element(button(m.ai_workbench_view())).toBeVisible()
  expect(button(m.ai_workbench_view()).elements()).toHaveLength(1)
  expect(app.chatCalls).toHaveLength(1)
  expect(useAiAssistantStore.getState().workbenchPreview).toBeNull()
})

test('冲突时只在点击后另存到历史，再选用时核验最新修订', async () => {
  const app = await preview()
  const recovery = {
    requestId: executionId,
    sourceVersionId: null,
    presetRevision: 'v1-0-0',
    revision: 2,
    mode: 'history',
    edits: [{ op: 'range', range: '7d' }],
  }
  app.event('workbench-conflict', recovery)
  app.finish()
  await expect.element(button(m.dashboard_workbench_history_only())).toBeVisible()
  expect(app.saveCalls).toEqual([])
  expect(app.lookups).toEqual([])
  expect(app.restoreCalls).toEqual([])
  await button(m.dashboard_workbench_history_only()).click()
  await expect.element(button(m.dashboard_workbench_select())).toBeVisible()
  expect(app.saveCalls).toEqual([recovery])
  expect(app.restoreCalls).toEqual([])
  await button(m.dashboard_workbench_select()).click()
  await expect.element(button(m.dashboard_workbench_current())).toBeVisible()
  expect(app.restoreCalls).toEqual([{ versionId: receipt.versionId, revision: 4 }])
})
