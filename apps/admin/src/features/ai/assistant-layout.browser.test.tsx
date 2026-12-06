import '@/styles/index.css'

import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { LAYOUT_MODES } from '@/components/layout/layout-capabilities'
import { Main } from '@/components/layout/main'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useLayout } from '@/context/layout-provider'
import { ThemeProvider } from '@/context/theme-provider'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { createRef, useImperativeHandle, type Ref } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

vi.mock('@/lib/sse', () => ({ useAdminSseStream: () => {} }))

type SelectLayout = ReturnType<typeof useLayout>['setLayoutMode']

function LayoutProbe({ controls }: { readonly controls: Ref<SelectLayout> }) {
  const { setLayoutMode } = useLayout()
  useImperativeHandle(controls, () => setLayoutMode)
  return (
    <div data-active-route="" className="flex min-h-0 flex-1 flex-col">
      <Main fixed>
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="h-[160dvh]" />
        </div>
      </Main>
    </div>
  )
}

test('停靠抽屉在七种布局和内容全屏退出时保留回复与输入，视口无溢出', async () => {
  const controls = createRef<SelectLayout>()
  const auth = useAuthStore.getState().auth
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: 'ai-layout-test',
        username: 'test',
        name: '测试用户',
        avatarUrl: null,
        departmentName: null,
        dataScope: 'SELF_ONLY',
        roles: [],
        permissions: ['ai:use'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  client.setQueryData(orpc.ai.listModels.queryKey(), [
    {
      id: 'stub-fast',
      label: '快速模型',
      providerName: '测试',
      supportsReasoning: false,
      supportsTools: true,
      isDefault: true,
    },
  ])
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/'] }),
    routeTree: createRootRoute({
      component: () => (
        <AuthenticatedLayout>
          <LayoutProbe controls={controls} />
        </AuthenticatedLayout>
      ),
    }),
  })
  const store = useAiAssistantStore.getState()
  store.selectConversation(null)
  store.setWidth(560)
  store.show()

  let stream: ReadableStreamDefaultController<string> | undefined
  let finished = false
  let detailDenied = false
  let detailReads = 0
  let historyReads = 0
  const nativeFetch = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/ai/getConversation')) {
      detailReads += 1
      if (detailDenied) {
        return Promise.resolve(
          Response.json(
            { json: { code: 'NOT_FOUND', status: 404, message: '会话不存在' } },
            { status: 404 },
          ),
        )
      }
      return Promise.resolve(
        Response.json({
          json: {
            title: '流式会话',
            status: 'active',
            modelId: 'stub-fast',
            pendingApprovals: [],
            approvalOutcomes: [],
          },
        }),
      )
    }
    if (url.endsWith('/ai/listMessages')) {
      historyReads += 1
      return Promise.resolve(
        Response.json({
          json: {
            items: [
              {
                id: 'main-message',
                sequence: 1,
                role: 'assistant',
                content: {
                  visibility: 'visible',
                  parts: finished ? [{ type: 'text', text: '部分回复已完成并落库' }] : [],
                },
                toolCards: [],
              },
            ],
            nextCursor: null,
            hasMore: false,
          },
        }),
      )
    }
    return url.endsWith('/api/ai/chat')
      ? Promise.resolve(
          new Response(
            new ReadableStream<string>({
              start(controller) {
                stream = controller
                controller.enqueue(
                  [
                    {
                      type: 'data-session',
                      transient: true,
                      data: {
                        conversationId: '0195b4e2-0000-7000-8000-000000000001',
                        title: '流式会话',
                        status: 'active',
                      },
                    },
                    { type: 'start', messageId: 'main-message' },
                    { type: 'text-start', id: 'main-text' },
                    { type: 'text-delta', id: 'main-text', delta: '部分回复' },
                  ]
                    .map((part) => `data: ${JSON.stringify(part)}\n\n`)
                    .join(''),
                )
              },
            }).pipeThrough(new TextEncoderStream()),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        )
      : nativeFetch(input, init)
  })
  onTestFinished(() => {
    root.unmount()
    host.remove()
    client.clear()
    vi.unstubAllGlobals()
    store.reset()
    useAuthStore.setState({ auth })
    localStorage.removeItem('layout_mode')
    localStorage.removeItem('layout_last_non_full_mode')
  })
  // 先完成路由加载和懒加载模块解析，布局断言只覆盖已挂接的抽屉。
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

  await expect
    .poll(() => host.querySelector('[data-slot="ai-assistant"]')?.textContent)
    .toContain('快速模型')
  const input = page.getByRole('textbox', { name: m.ai_prompt() })
  await input.fill('请查询数据')
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByText('部分回复')).toBeVisible()
  await input.fill('保留输入草稿')
  const initialDrawer = host.querySelector('[data-slot="ai-assistant"]')
  const initialInput = input.element()

  for (const mode of LAYOUT_MODES) {
    flushSync(() => controls.current?.(mode))
    expect(host.querySelector('[data-slot="admin-shell"]')?.getAttribute('data-layout-mode')).toBe(
      mode,
    )
    expect(host.querySelector('[data-slot="ai-assistant"]')).toBe(initialDrawer)
    expect(input.element()).toBe(initialInput)
    expect(initialInput).toHaveValue('保留输入草稿')
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    )
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(
      document.documentElement.clientHeight,
    )
  }

  const [exit] = host.querySelectorAll('[data-slot="full-content-exit"] button')
  expect(exit!.getBoundingClientRect().right).toBeLessThan(
    initialDrawer!.getBoundingClientRect().left,
  )
  await page.elementLocator(exit!).click()
  expect(host.querySelector('[data-slot="ai-assistant"]')).toBe(initialDrawer)
  const beforeReopen = historyReads
  flushSync(() => store.setOpen(false))
  expect(initialDrawer).toHaveClass('hidden')
  flushSync(() => store.setOpen(true))
  await expect.poll(() => historyReads).toBeGreaterThan(beforeReopen)
  await expect.poll(() => client.isFetching({ queryKey: orpc.ai.listMessages.key() })).toBe(0)
  await expect.element(page.getByText('部分回复')).toBeVisible()
  const beforeFinish = { detailReads, historyReads }
  finished = true
  stream?.enqueue(
    'data: {"type":"text-delta","id":"main-text","delta":"已完成"}\n\ndata: {"type":"text-end","id":"main-text"}\n\ndata: {"type":"finish"}\n\ndata: [DONE]\n\n',
  )
  stream?.close()
  await expect.poll(() => detailReads).toBeGreaterThan(beforeFinish.detailReads)
  await expect.poll(() => historyReads).toBeGreaterThan(beforeFinish.historyReads)
  await expect.element(page.getByText('部分回复已完成并落库')).toBeVisible()
  flushSync(() => store.setOpen(false))
  detailDenied = true
  flushSync(() => store.setOpen(true))
  await expect.element(page.getByRole('button', { name: m.ai_load_failed() })).toBeVisible()
  expect(initialDrawer).not.toHaveTextContent('部分回复')
}, 45000)
