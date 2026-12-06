import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AiChatRequestSchema } from '@verluma/contract'

import { AiChatError, createAiChatTransport, resolveAiModel } from './chat-transport'
import { getAiCommands } from './commands'
import { resolveAiNavigation } from './navigation'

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
        pageContext: { pathname: '/system/users', title: '客户端自由标题' },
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

  it('保留冲突状态与业务错误码', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ code: 'CONFLICT', message: '此模型需要新建对话' }, { status: 409 }),
    )
    const transport = createAiChatTransport(vi.fn())
    const request = transport.sendMessages({
      chatId: 'local',
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId,
      messages: [message],
    })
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

it('客户端跳转要求 AI 和目标权限，并过滤不支持的搜索条件', () => {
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
  ).toEqual({ pathname: '/system/roles', search: { keyword: '成员', status: undefined } })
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
