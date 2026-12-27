import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  AI_PAGE_SELECTION_LIMIT,
  AiChatRequestSchema,
  AiPageReadResultSchema,
} from '@verluma/contract'

import {
  AiChatConnectionError,
  AiChatError,
  createAiChatTransport,
  resolveAiModel,
} from './chat-transport'
import { getAiCommands } from './commands'
import { resolveAiNavigation } from './navigation'
import { captureAiPageContext, observeAiPageTabs, readAiPageContext } from './page-context'
import { canUndoAiPageFilters, continueOnPage, undoAiPageFilters } from './page-navigation'

const conversationId = '0195b4e2-0000-7000-8000-000000000001'
const messageId = '0195b4e2-0000-7000-8000-000000000002'

afterEach(() => {
  vi.unstubAllGlobals()
  useAiAssistantStore.getState().reset()
})

describe('AI 助手传输层', () => {
  const message = {
    id: messageId,
    role: 'user' as const,
    parts: [{ type: 'text' as const, text: '查用户' }],
  }

  it('提交本轮消息、模型选项和白名单路由，保留按需读取能力，并从响应头取得会话 ID', async () => {
    const received = vi.fn<(id: string) => void>()
    const send = vi.fn<typeof fetch>(
      async () =>
        new Response('data: [DONE]\n\n', { headers: { 'X-Ai-Conversation-Id': conversationId } }),
    )
    vi.stubGlobal('fetch', send)
    const transport = createAiChatTransport(received)
    const routeContext = { pathname: '/system/users' }
    await transport.sendMessages({
      chatId: 'local',
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId,
      messages: [
        { id: 'old', role: 'assistant', parts: [{ type: 'text', text: '旧内容' }] },
        message,
      ],
      body: {
        modelId: 'stub',
        reasoningEffort: 'max',
        conversationId,
        routeContext,
        browserPageRead: true,
        oldContext: '旧筛选',
      },
    })
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('/api/ai/chat')
    expect(init?.credentials).toBe('include')
    expect(typeof init?.body).toBe('string')
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '')
    expect(AiChatRequestSchema.parse(parsed)).toEqual({
      trigger: 'submit-message',
      conversationId,
      modelId: 'stub',
      reasoningEffort: 'max',
      routeContext,
      browserPageRead: true,
      message: { id: messageId, text: '查用户' },
    })
    expect(Object.keys(parsed).sort()).toEqual([
      'browserPageRead',
      'conversationId',
      'message',
      'modelId',
      'reasoningEffort',
      'routeContext',
      'trigger',
    ])
    expect(received).toHaveBeenCalledWith(conversationId)
  })

  it.each([
    { pathname: '/settings' },
    { pathname: '/system/users', title: '客户端自由标题' },
    { pathname: '//example.com' },
  ])('忽略非法路由上下文 %j 并继续发送消息', async (routeContext) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetchMock)
    await createAiChatTransport(vi.fn()).sendMessages({
      chatId: 'local',
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId,
      messages: [message],
      body: { routeContext, browserPageRead: true },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ai/chat',
      expect.objectContaining({
        body: JSON.stringify({
          trigger: 'submit-message',
          message: { id: messageId, text: '查用户' },
          browserPageRead: true,
        }),
      }),
    )
  })

  it.each(['approve-tool', 'reject-tool'] as const)('审批仅发送 %s 的决策标识', async (trigger) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetchMock)
    const transport = createAiChatTransport(vi.fn())
    const executionId = '0195b4e2-0000-7000-8000-000000000003'
    await transport.sendMessages({
      chatId: 'local',
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId: undefined,
      messages: [message],
      body: { trigger, executionId, conversationId, args: { status: 'disabled' } },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ai/chat',
      expect.objectContaining({
        credentials: 'include',
        body: JSON.stringify({ trigger, conversationId, executionId }),
      }),
    )
  })

  function sendMessage(abortSignal?: AbortSignal) {
    return createAiChatTransport(vi.fn()).sendMessages({
      chatId: 'local',
      abortSignal,
      trigger: 'submit-message',
      messageId,
      messages: [message],
    })
  }

  it('断网保留 SDK 识别的类型和错误消息，主动取消透传原错误', async () => {
    const offline = new TypeError('Failed to fetch')
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(offline))
    const request = sendMessage()
    await expect(request).rejects.toBeInstanceOf(AiChatConnectionError)
    await expect(request).rejects.toBeInstanceOf(TypeError)
    await expect(request).rejects.toMatchObject({ message: offline.message, cause: offline })
    await expect(sendMessage(AbortSignal.abort(offline))).rejects.toBe(offline)
  })

  it('响应流中途断开不标记为发送失败', async () => {
    const interrupted = new TypeError('network error')
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(interrupted)
      },
    })
    vi.stubGlobal('fetch', async () => new Response(stream))
    const reply = await sendMessage()
    await expect(reply.getReader().read()).rejects.toBe(interrupted)
  })

  it('保留冲突状态与业务错误码', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ code: 'CONFLICT', message: '此模型需要新建对话' }, { status: 409 }),
    )
    const request = sendMessage()
    await expect(request).rejects.toBeInstanceOf(AiChatError)
    await expect(request).rejects.toMatchObject({ status: 409, code: 'CONFLICT' })
  })
})

it('已失效的模型偏好回退到默认模型，有效的最近模型可继续使用', () => {
  const models = [
    { id: 'default', isDefault: true },
    { id: 'recent', isDefault: false },
  ]
  expect(resolveAiModel(models, 'removed', 'recent')?.id).toBe('default')
  expect(resolveAiModel(models, null, 'recent')?.id).toBe('recent')
  expect(resolveAiModel(models, 'recent', 'default')?.id).toBe('recent')
})

it('关闭登录态后清空抽屉和偏好，旧流无法复活会话', () => {
  const store = useAiAssistantStore.getState()
  store.show({ mode: 'prefill', text: '旧草稿' })
  store.setPinned(false)
  store.setWidth(560)
  store.selectModel('stub')
  store.updatePageSnapshot('/system/users', { activeFilters: { status: 'active' } })
  store.acceptSession(store.threadKey, conversationId)
  useAuthStore.getState().auth.reset()
  store.acceptSession(store.threadKey, conversationId)
  expect(useAiAssistantStore.getState()).toMatchObject({
    open: false,
    pinned: true,
    width: 420,
    activeConversationId: null,
    selectedModelId: null,
    pendingLaunch: null,
    pageSnapshots: {},
  })
})

it('按当前页面、AI 权限和业务权限计算指令', () => {
  expect(getAiCommands({ permissions: ['user:read'] }, '/system/users')).toEqual([])
  const commands = getAiCommands(
    { permissions: ['ai:use', 'ai:mutate', 'user:read', 'user:write'] },
    '/system/users',
  )
  expect(commands.map(({ id }) => id)).toEqual(['users', 'user-status', 'dashboard'])
  expect(
    getAiCommands({ permissions: ['ai:use', 'user:write'] }, '/system/users').map(({ id }) => id),
  ).toEqual(['dashboard'])
})

it('客户端跳转要求 AI 和目标权限，并拒绝不支持的搜索条件', () => {
  const input = { pathname: '/system/users', search: { keyword: '成员', status: 'active' } }
  expect(resolveAiNavigation({ permissions: ['ai:use'] }, input)).toBeNull()
  expect(resolveAiNavigation({ permissions: ['ai:use', 'user:read'] }, input)).toEqual(input)
  expect(resolveAiNavigation({ permissions: ['ai:use'] }, { pathname: '//example.com' })).toBeNull()
  expect(
    resolveAiNavigation(
      { permissions: ['ai:use', 'role:read'] },
      {
        ...input,
        pathname: '/system/roles',
      },
    ),
  ).toBeNull()
})

it('按标签保存页面状态，清理单个标签时保留其他标签', () => {
  const store = useAiAssistantStore.getState()
  store.updatePageSnapshot('/system/users', { selectedIds: [messageId] })
  store.updatePageSnapshot('/system/users', { activeFilters: { keyword: '成员' } })
  store.updatePageSnapshot('/system/notices', { selectedIds: [conversationId] })
  expect(useAiAssistantStore.getState().pageSnapshots).toEqual({
    '/system/users': { selectedIds: [messageId], activeFilters: { keyword: '成员' } },
    '/system/notices': { selectedIds: [conversationId] },
  })
  store.forgetPageSnapshots(['/system/users'])
  expect(useAiAssistantStore.getState().pageSnapshots).toEqual({
    '/system/notices': { selectedIds: [conversationId] },
  })
})

function setupUserPage() {
  const initialTabs = useTabsStore.getState()
  const { auth } = useAuthStore.getState()
  const stop = observeAiPageTabs()
  onTestFinished(() => {
    stop()
    useTabsStore.setState(initialTabs)
    useAuthStore.setState({ auth })
  })
  const user: AdminAuthProfile = {
    id: 'viewer',
    username: null,
    name: '列表测试',
    avatarUrl: null,
    departmentName: null,
    roles: [],
    permissions: ['ai:use', 'user:read', 'user:write'],
    isSuperAdmin: false,
    mustChangePassword: false,
    twoFactorEnabled: false,
  }
  useAuthStore.setState({ auth: { ...auth, user } })
  const pathname = '/system/users'
  initialTabs.openTab({
    key: pathname,
    href: pathname,
    title: '用户管理',
    routeId: '/_authenticated/system/users',
  })
  const store = useAiAssistantStore.getState()
  return { store, pathname, initialTabs, auth, user }
}

it('发问后改选来源页的用户，应在导航前停止', () => {
  vi.stubGlobal('document', new EventTarget())
  const { store, pathname, auth, user } = setupUserPage()
  useAuthStore.setState({
    auth: { ...auth, user: { ...user, permissions: [...user.permissions, 'role:read'] } },
  })
  store.acceptSession(store.threadKey, conversationId)
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const source = {
    ...captureAiPageContext(pathname),
    id: messageId,
    text: '打开角色列表并读取筛选',
  }
  store.updatePageSnapshot(pathname, { selectedIds: [messageId], selectedCount: 1 })
  const navigate = vi.fn<() => Promise<void>>(() => Promise.resolve())
  const dispose = continueOnPage(
    {
      pathname: '/system/roles',
      requestId: crypto.randomUUID(),
      field: 'filters',
      navigation: {
        conversationId,
        taskId: messageId,
        activationId: crypto.randomUUID(),
        callId: 'tool',
        waitFor: 'filters',
        inherit: false,
      },
    },
    source,
    navigate,
    () => true,
    () => {},
  )
  expect(dispose).toBeUndefined()
  expect(navigate).not.toHaveBeenCalled()
  expect(fetch.mock.calls[0]?.[1]?.body).toContain('"ready":"unavailable"')
})

it.each(['切页再返回', '列表失败', '改变选择', '改变筛选', '换会话', '撤权', '停止', '关闭助手'])(
  '导航等待列表时%s，旧数据不能冒充新结果',
  async (mode) => {
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const { store, pathname, user, auth } = setupUserPage()
    store.acceptSession(store.threadKey, conversationId)
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const source = { ...captureAiPageContext(pathname), id: messageId, text: '筛选用户' }
    const activationId = crypto.randomUUID()
    const accept = vi.fn<Parameters<typeof continueOnPage>[4]>()
    const dispose = continueOnPage(
      {
        pathname,
        requestId: crypto.randomUUID(),
        field: 'filters',
        navigation: {
          conversationId,
          taskId: messageId,
          activationId,
          callId: 'tool',
          search: { status: 'disabled', view: 'all' },
          waitFor: 'list',
          inherit: false,
        },
      },
      source,
      async () => {},
      () => store.threadKey === useAiAssistantStore.getState().threadKey,
      accept,
    )
    onTestFinished(() => dispose?.())
    store.updatePageSnapshot(pathname, {
      activationId,
      activeFilters: { status: 'disabled' },
      selectedIds: [],
      selectedCount: 0,
      listState: 'loading',
    })
    await Promise.resolve()
    expect(fetch).not.toHaveBeenCalled()
    switch (mode) {
      case '切页再返回':
        useTabsStore.setState({ activeKey: '/' })
        useTabsStore.setState({ activeKey: pathname })
        break
      case '列表失败':
        store.updatePageSnapshot(pathname, { listState: 'error' })
        break
      case '改变选择':
        store.updatePageSnapshot(pathname, { selectedIds: [messageId], selectedCount: 1 })
        break
      case '改变筛选':
        store.updatePageSnapshot(pathname, { activeFilters: { status: 'active' } })
        break
      case '换会话':
        store.selectConversation(null)
        break
      case '撤权':
        useAuthStore.setState({ auth: { ...auth, user: { ...user, permissions: ['ai:use'] } } })
        break
      case '停止':
        dispose?.()
        break
      case '关闭助手':
        store.setOpen(false)
        break
    }
    await Promise.resolve()
    store.updatePageSnapshot(pathname, { listState: 'ready' })
    await Promise.resolve()
    const completed = mode === '关闭助手' || mode === '列表失败'
    expect(accept).toHaveBeenCalledTimes(completed ? 1 : 0)
    const responses = fetch.mock.calls.map(([, init]) =>
      JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
    )
    const ready = mode === '列表失败' ? 'filters' : completed ? 'list' : 'unavailable'
    expect(responses).toMatchObject(
      mode === '换会话' || mode === '停止'
        ? []
        : [
            {
              navigation: { ready, activationId },
              result: completed
                ? { status: 'available', activeFilters: { status: 'disabled' } }
                : { status: 'unavailable' },
            },
          ],
    )
  },
)

it.each(['保持原状', '改了关键词', '关闭后重开', '手工选中', '打开表单', '换会话', '过期'])(
  '仅未被接管的这次筛选可撤销一次，%s',
  async (mode) => {
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const { store, pathname, initialTabs } = setupUserPage()
    const tab = {
      key: pathname,
      href: pathname + '?keyword=before&page=2&pageSize=50',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    }
    initialTabs.openTab(tab)
    store.acceptSession(store.threadKey, conversationId)
    store.updatePageSnapshot(pathname, { activeFilters: { keyword: 'before' }, listState: 'ready' })
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const source = { ...captureAiPageContext(pathname), id: messageId, text: '筛选启用用户' }
    const activationId = crypto.randomUUID()
    const navigate = vi.fn<() => Promise<void>>(async () => {})
    const dispose = continueOnPage(
      {
        pathname,
        requestId: crypto.randomUUID(),
        field: 'filters',
        navigation: {
          conversationId,
          taskId: messageId,
          activationId,
          callId: 'filter',
          search: { status: 'active' },
          waitFor: 'list',
          inherit: true,
        },
      },
      source,
      navigate,
      () => true,
      () => {},
    )
    onTestFinished(() => dispose?.())
    expect(navigate).toHaveBeenCalledOnce()
    // 原标签就绪的旧缓存不应给本次请求回执。
    await Promise.resolve()
    expect(fetch).not.toHaveBeenCalled()
    initialTabs.openTab({ ...tab, href: pathname + '?keyword=before&status=active&pageSize=50' })
    store.updatePageSnapshot(pathname, {
      activationId,
      activeFilters: { keyword: 'before', status: 'active' },
      listState: 'ready',
    })
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledOnce()
    expect(canUndoAiPageFilters(messageId)).toBe(true)
    expect(canUndoAiPageFilters(conversationId)).toBe(false)
    switch (mode) {
      case '改了关键词':
        store.updatePageSnapshot(pathname, {
          activeFilters: { keyword: 'after', status: 'active' },
        })
        break
      case '关闭后重开':
        initialTabs.closeTab(pathname)
        initialTabs.openTab(tab)
        break
      case '手工选中':
        store.updatePageSnapshot(pathname, { selectedIds: [messageId], selectedCount: 1 })
        break
      case '打开表单':
        store.updatePageSnapshot(pathname, { blocked: true })
        break
      case '换会话':
        store.selectConversation(null)
        break
      case '过期': {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
        onTestFinished(() => clock.mockRestore())
        break
      }
    }
    const restored = await undoAiPageFilters(messageId, navigate)
    expect(restored).toBe(mode === '保持原状')
    expect(await undoAiPageFilters(messageId, navigate)).toBe(false)
    expect(navigate).toHaveBeenCalledTimes(restored ? 2 : 1)
  },
)

it.each([
  { search: { keyword: ' ' } },
  { search: { status: 'active' as const }, clear: ['status' as const] },
  { clear: ['keyword' as const, 'keyword' as const] },
  { search: { view: 'all' as const } },
  { waitFor: 'activated' as const, search: { keyword: '越界' } },
])('拒绝冲突或无效的页面动作 %j', (action) => {
  vi.stubGlobal('document', new EventTarget())
  const { store, pathname } = setupUserPage()
  store.acceptSession(store.threadKey, conversationId)
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const navigate = vi.fn<() => Promise<void>>(async () => {})
  continueOnPage(
    {
      pathname,
      requestId: crypto.randomUUID(),
      field: 'filters',
      navigation: {
        conversationId,
        taskId: messageId,
        callId: 'invalid',
        activationId: crypto.randomUUID(),
        waitFor: 'list',
        inherit: true,
        ...action,
      },
    },
    { ...captureAiPageContext(pathname), id: messageId, text: '筛选' },
    navigate,
    () => true,
    () => {},
  )
  expect(navigate).not.toHaveBeenCalled()
  expect(fetch.mock.calls[0]?.[1]?.body).toContain('"ready":"unavailable"')
})

it('读取选择时核对发问页、标签刷新、当前权限和原选择', () => {
  const { store, pathname, initialTabs, auth, user } = setupUserPage()
  store.updatePageSnapshot(pathname, { selectedIds: [messageId], selectedCount: 1 })
  store.updatePageSnapshot(pathname, { activeFilters: { keyword: '原条件' } })
  let source = captureAiPageContext(pathname)
  const read = () => readAiPageContext({ field: 'selection' }, source)
  const filters = () => readAiPageContext({ field: 'filters' }, source)
  const unavailable = { status: 'unavailable' }
  expect(read()).toMatchObject({ status: 'available', selectedIds: [messageId], selectedCount: 1 })
  store.updatePageSnapshot(pathname, { activeFilters: { keyword: '原条件' } })
  expect(filters()).toMatchObject({ activeFilters: { keyword: '原条件' } })
  useTabsStore.setState({ activeKey: '/' })
  expect(read()).toEqual(unavailable)
  expect(filters()).toEqual(unavailable)
  useTabsStore.setState({ activeKey: pathname })
  expect(read()).toEqual(unavailable)
  expect(filters()).toEqual(unavailable)
  source = captureAiPageContext(pathname)
  expect(read()).toMatchObject({ status: 'available' })
  store.updatePageSnapshot(pathname, { activeFilters: { keyword: '新条件' } })
  expect(filters()).toEqual(unavailable)
  useAuthStore.setState({
    auth: { ...auth, user: { ...user, permissions: ['ai:use', 'user:read'] } },
  })
  expect(read()).toEqual(unavailable)
  useAuthStore.setState({ auth: { ...auth, user } })
  store.updatePageSnapshot(pathname, { selectedIds: [conversationId], selectedCount: 1 })
  expect(read()).toEqual(unavailable)
  initialTabs.refreshTab(pathname)
  expect(useAiAssistantStore.getState().pageSnapshots[pathname]).toBeUndefined()
  store.updatePageSnapshot(pathname, { activeFilters: { keyword: '原条件' } })
  expect(filters()).toEqual(unavailable)
  store.updatePageSnapshot(pathname, { selectedIds: [messageId], selectedCount: 1 })
  expect(read()).toEqual(unavailable)
})

it('跨页追加或更换截断样本之外的行后，旧提问不能读取新选择', () => {
  const { store, pathname } = setupUserPage()
  const sample = Array.from({ length: AI_PAGE_SELECTION_LIMIT }, () => crypto.randomUUID())
  const select = (selectedCount: number) =>
    store.updatePageSnapshot(pathname, { selectedIds: [...sample], selectedCount })
  select(sample.length)
  const original = captureAiPageContext(pathname)
  select(sample.length + 1)
  const appended = captureAiPageContext(pathname)
  const target = { field: 'selection' } as const
  expect(readAiPageContext(target, original)).toEqual({ status: 'unavailable' })
  expect(readAiPageContext(target, appended)).toMatchObject({
    selectedIds: sample,
    selectedCount: sample.length + 1,
  })
  select(sample.length + 1)
  expect(readAiPageContext(target, appended)).toEqual({ status: 'unavailable' })
})

it.each([
  { selectedIds: [messageId] },
  { selectedIds: [messageId, messageId.toUpperCase()], selectedCount: 2 },
  { selectedIds: [messageId], selectedCount: 80 },
  { selectedIds: [messageId], selectedCount: 0 },
  { selectedIds: [messageId], selectedCount: 1, activeFilters: { status: 'active' } },
  { selectedIds: [messageId], selectedCount: 1, truncated: true },
  { selectedCount: 1 },
])('拒绝重复、错配或伪造截断标识的选择 %j', (selection) => {
  expect(
    AiPageReadResultSchema.safeParse({
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
      ...selection,
    }).success,
  ).toBe(false)
})
