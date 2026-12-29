import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { expect, test, type Page } from '@playwright/test'
import type { z } from 'zod'

import {
  AiChatRequestSchema,
  AiPageReadResponseSchema,
  AiRunSchema,
  isPermission,
  AiToolExecutionOutputSchema,
  ContinueAiRunInputSchema,
  type AiRun,
  type AiActionableToolError,
  type AiPageReadRequestSchema,
  type AiPageReadTargetSchema,
  type AiMessageSchema,
  type AiToolCard,
  type Permission,
} from '@verluma/contract'

import { ADMIN_PROFILE, MEMBER_PROFILE, installMockApi } from './fixtures/mock-api'

const ids = {
  first: '0195b4e2-0000-7000-8000-000000000601',
  fresh: '0195b4e2-0000-7000-8000-000000000602',
  history: '0195b4e2-0000-7000-8000-000000000603',
  archived: '0195b4e2-0000-7000-8000-000000000604',
}
const timestamp = '2026-11-25T00:00:00Z'
const models = [
  {
    id: 'stub-fast',
    label: '快速模型',
    providerName: '测试',
    supportsReasoning: false,
    supportsTools: true,
    isDefault: true,
  },
  {
    id: 'stub-reasoning',
    label: '推理模型',
    providerName: '测试',
    supportsReasoning: true,
    supportsTools: true,
    isDefault: false,
  },
  {
    id: 'stub-external',
    label: '外部模型',
    providerName: '测试',
    supportsReasoning: false,
    supportsTools: false,
    isDefault: false,
  },
]
const detail = (id: string, status: 'active' | 'archived' = 'active') => ({
  id,
  title: status === 'archived' ? '归档会话' : '历史会话',
  status,
  modelId: 'stub-fast',
  messageCount: 35,
  lastMessageAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
})
type RequestBody = Extract<
  ReturnType<typeof AiChatRequestSchema.parse>,
  { trigger: 'submit-message' }
>
type ChatCall = {
  readonly body: RequestBody
  readonly raw: Record<string, unknown>
  readonly origin?: string
  readonly cookie?: string
}
type DecisionBody = Exclude<ReturnType<typeof AiChatRequestSchema.parse>, RequestBody>
type ApprovalCard = Extract<AiToolCard, { visibility: 'current' }>
type SavedMessage = ReturnType<typeof AiMessageSchema.parse>
const approvalMessageId = '0195b4e2-0000-7000-8000-000000000605'
const executionId = '0195b4e2-0000-7000-8000-000000000606'

function pendingCard(expiresAt = new Date(Date.now() + 60_000).toISOString()): ApprovalCard {
  return {
    conversationId: ids.first,
    executionId,
    toolName: 'setUserStatus',
    riskTier: 'write',
    changeSummary: '将浏览器成员设为禁用',
    expiresAt,
    approvalStatus: 'pending',
    executionStatus: 'pending',
    args: { id: MEMBER_PROFILE.user.id, status: 'disabled' },
    result: null,
    visibility: 'current',
    notice: '当前可见结果',
  }
}

function decidedCard(card: ApprovalCard, trigger: DecisionBody['trigger']): ApprovalCard {
  const approved = trigger === 'approve-tool'
  return {
    ...card,
    approvalStatus: approved ? 'approved' : 'rejected',
    executionStatus: approved ? 'succeeded' : 'cancelled',
    result: approved ? { status: 'disabled' } : null,
  }
}

type AiMock = {
  calls: ChatCall[]
  selectionIds?: string[]
  formFields?: Record<string, string>
  persistedForm?: Record<string, string>
  dictRun?: AiRun
  pageReadTargets: Partial<Record<string, z.output<typeof AiPageReadTargetSchema>>>
  pageReadResponses: z.output<typeof AiPageReadResponseSchema>[]
  decisions: DecisionBody[]
  userQueries: number
  activeUsers?: { id: string; name: string; status: string }[]
  card?: ApprovalCard
  approvalOlder?: boolean
  redactHistory?: boolean
  detailDenied?: boolean
  detailHold?: Promise<void>
  historyHold?: Promise<void>
  messages: Map<string, SavedMessage[]>
  approvalLookups: string[][]
  entered: string[]
  conversations: ReturnType<typeof detail>[]
  conversationPageSize?: number
  hold?: Promise<void>
  release?: () => void
}
const testApiOrigin = process.env.VERLUMA_AI_E2E_API_ORIGIN
const crossOrigin = testApiOrigin ? new URL(testApiOrigin) : undefined
const cors = {
  'access-control-allow-origin': 'http://localhost:4173',
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type, x-vercel-ai-sdk',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
}
const streamHeaders = {
  ...cors,
  'content-type': 'text/event-stream; charset=utf-8',
  'x-vercel-ai-ui-message-stream': 'v1',
}

let mock: AiMock
let closeApi: (() => Promise<void>) | undefined

const frame = (part: object | '[DONE]') =>
  `data: ${part === '[DONE]' ? part : JSON.stringify(part)}\n\n`

function chatResponse(input: unknown, origin?: string, cookie?: string) {
  const body = AiChatRequestSchema.parse(input)
  if (body.trigger !== 'submit-message') {
    if (
      !mock.card ||
      body.conversationId !== mock.card.conversationId ||
      body.executionId !== mock.card.executionId
    ) {
      throw new Error('审批单与会话不匹配')
    }
    mock.decisions.push(JSON.parse(JSON.stringify(input)))
    mock.card = decidedCard(mock.card, body.trigger)
    const { toolName, approvalStatus, executionStatus, result } = mock.card
    return {
      initial: frame({
        type: 'data-execution',
        transient: true,
        data: {
          conversationId: body.conversationId,
          executionId: body.executionId,
          toolName,
          approvalStatus,
          executionStatus,
          resultSummary: result,
        },
      }),
      final: [
        {
          type: 'data-continuation',
          transient: true,
          data: { message: '审批已提交，模型续写失败' },
        },
        { type: 'finish' },
        '[DONE]' as const,
      ]
        .map(frame)
        .join(''),
      headers: streamHeaders,
      hold: mock.hold,
    }
  }
  mock.calls.push({ body, raw: JSON.parse(JSON.stringify(input)), origin, cookie })
  if (body.conversationId && body.modelId === 'stub-external') {
    return { error: { code: 'CONFLICT', message: '此模型需要新建对话', traceId: 'mock-conflict' } }
  }
  const conversationId =
    body.conversationId ?? (body.modelId === 'stub-external' ? ids.fresh : ids.first)
  if (!mock.conversations.some(({ id }) => id === conversationId)) {
    mock.conversations.unshift(detail(conversationId))
  }
  const { text } = body.message
  if (text === '提议禁用用户') {
    mock.card = pendingCard()
    mock.conversations = [detail(conversationId)]
    return {
      initial: [
        {
          type: 'data-session',
          transient: true,
          data: { conversationId, title: '审批会话', status: 'active' },
        },
        { type: 'start', messageId: approvalMessageId },
        {
          type: 'tool-input-available',
          toolCallId: 'write-user',
          toolName: 'setUserStatus',
          dynamic: true,
          input: mock.card.args,
        },
        {
          type: 'tool-output-available',
          toolCallId: 'write-user',
          dynamic: true,
          output: { kind: 'card', card: mock.card },
        },
        { type: 'finish' },
        '[DONE]' as const,
      ]
        .map(frame)
        .join(''),
      final: '',
      headers: streamHeaders,
    }
  }
  const stored = mock.messages.get(conversationId) ?? []
  mock.messages.set(conversationId, stored)
  const sequence = (stored[0]?.sequence ?? 0) + 1
  const assistant: SavedMessage = {
    id: crypto.randomUUID(),
    sequence: sequence + 1,
    role: 'assistant',
    createdAt: timestamp,
    content: { visibility: 'visible', parts: [] },
    toolCards: [],
  }
  stored.unshift(assistant, {
    id: body.message.id,
    sequence,
    role: 'user',
    createdAt: timestamp,
    content: { visibility: 'visible', parts: [{ type: 'text', text }] },
    toolCards: [],
  })
  const chunks = [
    ...(text === '仅响应头回退'
      ? []
      : [
          {
            type: 'data-session',
            data: { conversationId, title: '测试对话', status: 'active' },
            transient: true,
          },
        ]),
    { type: 'start', messageId: assistant.id },
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: '正在返回数据。' },
  ]
  const ambiguousDepartment = {
    code: 'AMBIGUOUS_MATCH',
    message: '找到多个匹配部门。',
    hint: '请使用部门编码。',
    retryable: true,
  } satisfies AiActionableToolError
  const activeList =
    text === '查启用账号' || text === '只在聊天里列出启用用户' ? mock.activeUsers : undefined
  const extras =
    text === '旧版跳转请求'
      ? [
          {
            type: 'tool-input-available',
            dynamic: true,
            toolName: 'navigateToPage',
            toolCallId: 'nav',
            input: { pathname: '/system/users', search: { status: 'disabled' } },
          },
        ]
      : text === '查看卡片' || activeList
        ? [
            ...(activeList
              ? []
              : [
                  { type: 'reasoning-start', id: 'reasoning' },
                  { type: 'reasoning-delta', id: 'reasoning', delta: '先查询当前权限内的用户。' },
                  { type: 'reasoning-end', id: 'reasoning' },
                  {
                    type: 'tool-input-available',
                    dynamic: true,
                    toolName: 'queryUsers',
                    toolCallId: 'ambiguous-department',
                    input: {},
                  },
                  {
                    type: 'tool-output-available',
                    dynamic: true,
                    toolCallId: 'ambiguous-department',
                    output: { kind: 'recoverable_error', error: ambiguousDepartment },
                  },
                ]),
            {
              type: 'tool-input-available',
              dynamic: true,
              toolName: 'queryUsers',
              toolCallId: 'read',
              input: {},
            },
            {
              type: 'tool-output-available',
              dynamic: true,
              toolCallId: 'read',
              output: {
                kind: 'card',
                card: {
                  visibility: 'current',
                  notice: '当前可见结果',
                  toolName: 'queryUsers',
                  executionId: ids.history,
                  approvalStatus: 'not_required',
                  executionStatus: 'succeeded',
                  expiresAt: null,
                  args: null,
                  result: {
                    items: activeList ?? [{ id: 'safe-row', name: '浏览器成员', status: 'active' }],
                  },
                },
              },
            },
          ]
        : []
  const diagnosis: object[] = []
  if (text === '核实菜单权限') {
    const card = {
      visibility: 'current',
      notice: '当前可见结果',
      toolName: 'diagnoseMenuAccess',
      executionId: ids.history,
      approvalStatus: 'not_required',
      executionStatus: 'succeeded',
      expiresAt: null,
      args: null,
      result: { rowScope: 'self' },
    }
    diagnosis.push(
      {
        type: 'tool-input-available',
        dynamic: true,
        toolName: card.toolName,
        toolCallId: 'diagnosis',
        input: {},
      },
      {
        type: 'tool-output-available',
        dynamic: true,
        toolCallId: 'diagnosis',
        output: { kind: 'card', card },
      },
    )
  }
  const target = mock.pageReadTargets[text]
  const pageRead =
    target && body.browserPageRead
      ? frame({
          type: 'data-page-read',
          transient: true,
          data: { requestId: crypto.randomUUID(), ...target },
        })
      : ''
  const initial = chunks.map(frame).join('') + pageRead
  mock.dictRun = undefined
  if (text === '核对订单状态并预填' && body.dictView) {
    mock.dictRun = AiRunSchema.parse({
      ...body.dictView,
      runId: crypto.randomUUID(),
      version: 1,
      callId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      action: { type: 'draft', code: 'order_status', name: '订单状态' },
    })
  }
  const final = [
    { type: 'text-delta', id: 'text', delta: `已回答 ${text}` },
    { type: 'text-end', id: 'text' },
    ...extras,
    ...diagnosis,
    ...(body.formView && mock.formFields
      ? [
          {
            type: 'data-form-run',
            transient: true,
            data: {
              ...body.formView,
              pathname: body.routeContext?.pathname,
              runId: crypto.randomUUID(),
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              fields: mock.formFields,
            },
          },
        ]
      : []),
    ...(body.disableView && text === '请停用我勾选的账号'
      ? [
          {
            type: 'data-disable-selection',
            transient: true,
            data: { ...body.disableView, runId: crypto.randomUUID() },
          },
        ]
      : []),
    ...(mock.selectionIds && body.selectionView && text === '筛选并选中研发中心全部停用账号'
      ? [
          {
            type: 'data-user-selection',
            transient: true,
            data: {
              ...body.selectionView,
              runId: crypto.randomUUID(),
              version: 1,
              callId: crypto.randomUUID(),
              expiresAt: new Date(Date.now() + 60000).toISOString(),
              departmentId: MEMBER_PROFILE.department.id,
              status: 'disabled',
              ids: mock.selectionIds,
            },
          },
        ]
      : []),
    ...(mock.dictRun
      ? [
          {
            type: 'data-page-run',
            data: {
              ...mock.dictRun,
              action: { type: 'draft', code: 'old_status', name: '历史记录' },
            },
          },
          { type: 'data-page-run', transient: true, data: mock.dictRun },
          { type: 'data-page-run', transient: true, data: mock.dictRun },
        ]
      : []),
    { type: 'finish' },
    '[DONE]' as const,
  ]
    .map(frame)
    .join('')
  return {
    initial,
    final,
    complete: () => {
      assistant.content = {
        visibility: 'visible',
        parts: [{ type: 'text', text: `正在返回数据。已回答 ${text}` }],
        contextUsage: { modelId: body.modelId ?? 'stub-fast', usedTokens: 2048 },
      }
      if (diagnosis.length) {
        assistant.content = { visibility: 'hidden', notice: '历史业务数据已隐藏' }
        assistant.toolCards = [assistant.content]
      }
      for (const part of extras) {
        if (part.type === 'reasoning-delta' && part.delta) {
          assistant.content.parts.push({ type: 'reasoning', text: part.delta })
        } else if (part.type === 'tool-output-available') {
          const output = AiToolExecutionOutputSchema.parse(part.output)
          if (output.kind === 'card') {
            assistant.toolCards.push(output.card)
          }
        }
      }
    },
    headers:
      text === '仅响应头回退'
        ? {
            ...streamHeaders,
            'x-ai-conversation-id': conversationId,
            'access-control-expose-headers': 'X-Ai-Conversation-Id',
          }
        : streamHeaders,
    hold: text === '保持流式输出' || mock.dictRun || mock.selectionIds ? mock.hold : undefined,
  }
}

test.beforeAll(async () => {
  if (!crossOrigin) {
    return
  }
  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors).end()
      return
    }
    try {
      const buffers = []
      for await (const chunk of request) {
        buffers.push(chunk)
      }
      const input: unknown = JSON.parse(Buffer.concat(buffers).toString('utf8'))
      const pageRead = AiPageReadResponseSchema.safeParse(input)
      if (pageRead.success) {
        mock.pageReadResponses.push(pageRead.data)
        response.writeHead(204, cors).end()
        return
      }
      const payload = chatResponse(input, request.headers.origin, request.headers.cookie)
      if (payload.error) {
        response
          .writeHead(409, { ...cors, 'content-type': 'application/json' })
          .end(JSON.stringify(payload.error))
      } else {
        response.writeHead(200, payload.headers).write(payload.initial)
        await payload.hold
        payload.complete?.()
        response.end(payload.final)
      }
    } catch {
      response.writeHead(500, cors).end()
    }
  }
  const server = createServer((request, response) => {
    void respond(request, response)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(crossOrigin.port), crossOrigin.hostname, resolve)
  })
  closeApi = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
})

test.beforeEach(() => {
  mock = {
    calls: [],
    pageReadTargets: {},
    pageReadResponses: [],
    decisions: [],
    userQueries: 0,
    entered: [],
    conversations: [],
    messages: new Map(),
    approvalLookups: [],
  }
})

test.afterEach(() => {
  mock.release?.()
})

test.afterAll(async () => {
  await closeApi?.()
})

async function installAiApi(
  page: Page,
  permissions: Permission[],
  basePermissions?: readonly Permission[],
) {
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', async (route) => {
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: [...(basePermissions ?? ADMIN_PROFILE.permissions), ...permissions],
        },
      },
    })
  })
  await page.route('**/api/rpc/admin/ai/**', async (route) => {
    const procedure = route.request().url().split('/ai/').at(-1)
    const input = route.request().postDataJSON()?.json
    const ok = (json: unknown) => route.fulfill({ headers: cors, json: { json } })
    mock.entered.push(`${procedure}:${input?.cursor ?? input?.keyword ?? ''}`)
    switch (procedure) {
      case 'listModels':
        return ok(models)
      case 'listConversations': {
        const all = mock.conversations.filter(({ title }) => title.includes(input?.keyword ?? ''))
        const pageNumber = input?.page ?? 1
        const pageSize = mock.conversationPageSize ?? 1
        const items = all.slice((pageNumber - 1) * pageSize, pageNumber * pageSize)
        return ok({
          items,
          pagination: {
            page: pageNumber,
            pageSize,
            total: all.length,
            totalPages: Math.ceil(all.length / pageSize),
          },
        })
      }
      case 'getConversation': {
        await mock.detailHold
        if (mock.detailDenied) {
          return route.fulfill({
            headers: cors,
            status: 404,
            json: {
              json: { defined: true, code: 'NOT_FOUND', status: 404, message: '会话不存在' },
            },
          })
        }
        const card = mock.card?.conversationId === input.id ? mock.card : undefined
        const approvalExecutionIds: string[] = input.approvalExecutionIds ?? []
        if (approvalExecutionIds.length) {
          mock.approvalLookups.push(approvalExecutionIds)
        }
        return ok({
          ...mock.conversations.find(({ id }) => id === input.id),
          pendingApprovals: card?.approvalStatus === 'pending' ? [card] : [],
          approvalOutcomes:
            card &&
            approvalExecutionIds.includes(card.executionId) &&
            card.approvalStatus !== 'pending'
              ? [
                  {
                    executionId: card.executionId,
                    toolName: card.toolName,
                    executionStatus: card.executionStatus,
                  },
                ]
              : [],
        })
      }
      case 'listMessages': {
        await mock.historyHold
        if (mock.card && !mock.approvalOlder && input?.id === mock.card.conversationId) {
          return ok({
            items: [
              {
                id: approvalMessageId,
                sequence: 1,
                role: 'assistant',
                createdAt: timestamp,
                content: { visibility: 'visible', parts: [] },
                toolCards: [mock.card],
              },
            ],
            nextCursor: null,
            hasMore: false,
          })
        }
        const stored = mock.messages.get(input.id)
        if (stored) {
          return ok({ items: stored, nextCursor: null, hasMore: false })
        }
        const older = input?.cursor === 'older-than-6'
        const length = older || input?.id === ids.archived ? 5 : 30
        const items = Array.from({ length }, (_, index) => {
          const sequence = (older ? 5 : 35) - index
          const id = `0195b4e2-0000-7000-8000-${String(sequence).padStart(12, '0')}`
          const hidden = mock.redactHistory || sequence === 31
          return {
            id,
            sequence,
            role: 'assistant',
            createdAt: timestamp,
            content: hidden
              ? { visibility: 'hidden', notice: '历史业务数据已隐藏' }
              : {
                  visibility: 'visible',
                  parts: [
                    { type: 'text', text: `历史消息 ${sequence} ${'长消息内容。'.repeat(24)}` },
                  ],
                },
            toolCards:
              !hidden && sequence === 5 && mock.approvalOlder && mock.card
                ? [mock.card]
                : !hidden && sequence === 35 && mock.approvalOlder
                  ? [
                      {
                        visibility: 'current',
                        notice: '当前可见结果',
                        toolName: 'queryUsers',
                        executionId: ids.history,
                        approvalStatus: 'not_required',
                        executionStatus: 'succeeded',
                        expiresAt: null,
                        args: null,
                        result: {
                          items: [{ id: 'safe-row', name: '缓存工具姓名', status: 'active' }],
                        },
                      },
                    ]
                  : [],
          }
        })
        return ok({
          items,
          nextCursor: older || input?.id === ids.archived ? null : 'older-than-6',
          hasMore: !older,
        })
      }
      case 'renameConversation': {
        const updated = mock.conversations.find(({ id }) => id === input.id)!
        updated.title = input.title
        return ok(updated)
      }
      case 'removeConversation':
        mock.conversations = mock.conversations.filter(({ id }) => id !== input.id)
        return ok({ id: input.id, deleted: true })
      default:
        return route.fallback()
    }
  })
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    mock.userQueries += 1
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          items: [
            {
              ...MEMBER_PROFILE.user,
              departmentId: MEMBER_PROFILE.department.id,
              departmentCode: MEMBER_PROFILE.department.code,
              departmentName: MEMBER_PROFILE.department.name,
              status: mock.card?.executionStatus === 'succeeded' ? 'disabled' : 'active',
              isSuperAdmin: false,
              roleIds: [],
              departmentIds: [],
              memberships: [],
              roleBindings: [],
              roleCodes: MEMBER_PROFILE.roles,
              updatedAt: timestamp,
            },
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        },
      },
    })
  })
  if (!crossOrigin) {
    await page.route('**/api/ai/chat', async (route) => {
      const input: unknown = route.request().postDataJSON()
      const pageRead = AiPageReadResponseSchema.safeParse(input)
      if (pageRead.success) {
        mock.pageReadResponses.push(pageRead.data)
        await route.fulfill({ status: 204 })
        return
      }
      const payload = chatResponse(input)
      if (payload.error) {
        await route.fulfill({ status: 409, json: payload.error })
      } else {
        await payload.hold
        payload.complete?.()
        await route.fulfill({ headers: payload.headers, body: payload.initial + payload.final })
      }
    })
  }
}

const drawer = (page: Page) => page.locator('[data-slot="ai-assistant"]')
const prompt = (page: Page) => drawer(page).getByRole('textbox', { name: '输入你的问题' })

async function openCommands(page: Page) {
  await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
  await page.keyboard.press('Control+K')
  const dialog = page.locator('[data-slot="command-dialog"]')
  await expect(dialog).toBeVisible()
  return dialog
}

async function askFromCommands(page: Page, text: string) {
  const dialog = await openCommands(page)
  const input = dialog.getByRole('combobox')
  await input.fill(text)
  await expect(dialog.getByRole('option').first()).toHaveText(`✨ 向 AI 助手提问：“${text}”`)
  await input.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(drawer(page)).toBeVisible()
}

async function openAssistant(page: Page, waitForPrompt = true) {
  const dialog = await openCommands(page)
  await dialog.getByRole('option', { name: '打开 AI 助手', exact: true }).click()
  await expect(drawer(page)).toBeVisible()
  if (waitForPrompt) {
    await expect(prompt(page)).toBeEnabled()
  }
}

async function closeAssistant(page: Page) {
  await drawer(page)
    .getByRole('button', { name: /^(关闭|收起回复)$/ })
    .click()
  await expect(drawer(page)).toBeHidden()
}

async function send(page: Page, text: string) {
  await prompt(page).fill(text)
  await prompt(page).press('Enter')
}

async function askForPage(
  page: Page,
  text: string,
  target: z.output<typeof AiPageReadTargetSchema>,
  expected: z.output<typeof AiPageReadResponseSchema>['result'],
) {
  const index = mock.pageReadResponses.length
  mock.pageReadTargets[text] = target
  await send(page, text)
  await expect(drawer(page).getByText(`正在返回数据。已回答 ${text}`)).toBeVisible()
  await expect.poll(() => mock.pageReadResponses[index]?.result).toEqual(expected)
}

async function chooseModel(page: Page, label: string) {
  await drawer(page).getByRole('button', { name: '选择模型' }).click()
  await page.getByRole('option', { name: new RegExp(label) }).click()
  await expect(drawer(page).getByRole('button', { name: '选择模型' })).toContainText(label)
}

test('AI Agent 首帧显示欢迎页和有权限的推荐任务，不等模型和会话列表', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read'], [])
  const modelsReady = Promise.withResolvers<void>()
  const historyReady = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/ai/listModels', async (route) => {
    await modelsReady.promise
    await route.fallback()
  })
  await page.route('**/api/rpc/admin/ai/listConversations', async (route) => {
    await historyReady.promise
    await route.fallback()
  })
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const home = document.querySelector('[data-ai-mode="home"]')
      if (home) {
        document.documentElement.dataset.firstAgentFrame = home.textContent
        observer.disconnect()
      }
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  try {
    await page.goto('/ai-agent')
    const home = drawer(page)
    await expect(home).toBeVisible({ timeout: 15_000 })
    const first = await page.locator('html').getAttribute('data-first-agent-frame')
    expect(first).toContain('今天想处理什么？')
    expect(first).toContain('推荐任务')
    await expect(home.getByRole('heading', { name: '今天想处理什么？' })).toBeVisible()
    await expect(home.getByRole('button', { name: /看板分析/ })).toBeVisible()
    await expect(home.getByRole('button', { name: /权限排查|公告助手/ })).toHaveCount(0)
    await expect(prompt(page)).toBeVisible()
    await expect(home.getByText('加载中…')).toHaveCount(0)
    modelsReady.resolve()
    await expect(home.getByText('快速模型')).toBeVisible()
    await expect(home.getByRole('heading', { name: '推荐任务' })).toBeVisible()
    await expect(home.getByText('加载中…')).toHaveCount(0)
    await expect(home.getByRole('button', { name: '发送' })).toBeDisabled()
  } finally {
    modelsReady.resolve()
    historyReady.resolve()
  }
  await expect(prompt(page)).toBeEnabled()
  await expect(drawer(page).getByRole('heading', { name: '推荐任务' })).toBeVisible()
  expect(mock.entered.filter((entry) => entry === 'listConversations:')).toHaveLength(1)
  expect(mock.calls).toHaveLength(0)
})

test('AI Agent 推荐任务按权限轮换，预填草稿并可恢复最近会话', async ({ page }) => {
  await installAiApi(page, [
    'ai:use',
    'user:read',
    'role:read',
    'audit:read',
    'ops:read',
    'ai:mutate',
    'notice:write',
  ])
  mock.conversationPageSize = 20
  mock.conversations = [
    { ...detail(ids.history), title: '排查运营角色的菜单权限' },
    { ...detail(ids.first), title: '查询昨日系统操作记录' },
    { ...detail(ids.fresh), title: '创建系统维护公告' },
    { ...detail(ids.archived, 'archived'), title: '更早的会话' },
  ]
  await page.goto('/ai-agent')
  await drawer(page).getByRole('button', { name: '新建对话' }).click()
  const recent = drawer(page).getByRole('button', { name: /排查运营角色的菜单权限/ })
  await expect(recent).toBeVisible()
  await expect(drawer(page).getByText('更早的会话')).toHaveCount(0)
  await expect(prompt(page)).toBeEnabled()
  await drawer(page)
    .getByRole('button', { name: /权限排查/ })
    .click()
  await expect(prompt(page)).toHaveValue(/请核对成员/)
  await expect(prompt(page)).toBeFocused()
  await expect(drawer(page).getByRole('button', { name: /公告助手/ })).toBeDisabled()
  await prompt(page).fill('')
  await drawer(page).getByRole('button', { name: '换一批' }).click()
  await expect(drawer(page).getByRole('button', { name: /看板分析/ })).toBeVisible()
  await drawer(page).getByRole('button', { name: '查看全部' }).click()
  await page.getByRole('textbox', { name: '搜索历史会话' }).press('Escape')
  await recent.click()
  await expect(drawer(page).getByText(/历史消息 35/)).toBeVisible()
})

for (const width of [1440, 390]) {
  test(`AI Agent 整页对话在 ${width} 宽度从欢迎页进入消息流`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await installAiApi(page, ['ai:use', 'user:read', 'audit:read', 'ops:read'], [])
    await page.goto('/ai-agent')
    const welcome = page.getByRole('heading', { name: '今天想处理什么？' })
    await expect(welcome).toBeVisible()
    await expect(prompt(page)).toBeEnabled()
    await expect(drawer(page).getByRole('button', { name: '收起回复' })).toHaveCount(0)
    await expect(prompt(page)).toBeInViewport()
    const start = await prompt(page).boundingBox()
    expect(start!.y).toBeLessThan(844 * 0.65)
    await expect(
      drawer(page).getByRole('button', { name: /权限排查|公告助手|换一批/ }),
    ).toHaveCount(0)
    await drawer(page)
      .getByRole('button', { name: /看板分析/ })
      .click()
    await expect(welcome).toBeHidden()
    await expect(drawer(page).getByText(/已回答 查看个人看板概况/)).toBeVisible()
    await expect(prompt(page)).toBeInViewport()
    const bottom = await prompt(page).boundingBox()
    expect(bottom!.y).toBeGreaterThan(start!.y + 100)
    await drawer(page).getByRole('button', { name: '新建对话' }).click()
    await expect(welcome).toBeVisible()
  })
}

test('AI Agent 首页忽略旧的关闭偏好，默认展示服务端预测', async ({ page }) => {
  await installAiApi(page, ['ai:use'])
  await page.addInitScript(() => localStorage.setItem('ai_composer_predictions', 'false'))
  await page.route('**/api/rpc/admin/ai/listModels', (route) =>
    route.fulfill({ headers: cors, json: { json: [{ ...models[0], supportsPredictions: true }] } }),
  )
  await page.route('**/api/rpc/admin/ai/predictMessage', (route) =>
    route.fulfill({ headers: cors, json: { json: { prediction: '继续查看本月数据' } } }),
  )
  await page.goto('/')
  await expect(page).toHaveURL(/\/ai-agent$/)
  await expect(drawer(page).getByRole('button', { name: '输入预测' })).toHaveCount(0)
  await send(page, '查看上月数据')
  await expect(prompt(page)).toHaveAttribute('placeholder', '继续查看本月数据')
})

test('AI Agent 与概览看板之间手动切换时收起助手并保留草稿', async ({ page }) => {
  await installAiApi(page, ['ai:use'])
  await page.goto('/')
  const agent = page.locator('a[href="/ai-agent"][data-sidebar="menu-button"]')
  await expect(agent).toBeVisible()
  await expect(page.getByRole('tab').first()).toHaveText(/AI Agent/)
  await expect(page.getByRole('link', { name: /^(AI Agent|概览看板)$/ }).first()).toHaveText(
    'AI Agent',
  )
  await expect(page).toHaveURL(/\/ai-agent$/)
  await expect(page.locator('[data-ai-mode="home"]')).toBeVisible()
  await prompt(page).fill('保留草稿')
  await expect(page.getByRole('button', { name: '工作台历史' })).toBeHidden()
  await page.getByRole('link', { name: '概览看板', exact: true }).click()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(prompt(page)).toBeHidden()
  await agent.click()
  await expect(prompt(page)).toHaveValue('保留草稿')
})

test('新端忽略旧版 navigateToPage 工具指令，页面保持原样', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read'])
  await page.goto('/dashboard')
  await openAssistant(page)
  await send(page, '旧版跳转请求')
  await expect(drawer(page).getByText(/已回答 旧版跳转请求/)).toBeVisible()
  await expect(page).toHaveURL(/\/dashboard$/)
  expect(mock.calls[0]?.raw.pageProtocol).toBe(2)
  expect(mock.userQueries).toBe(0)
  expect(mock.pageReadResponses).toHaveLength(0)
})

test('手动离开 AI Agent 不展开助手，AI 跳转看板仅当次接续对话', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read'])
  await page.goto('/ai-agent')
  const users = page.locator('a[href="/system/users"][data-sidebar]')
  await expect(prompt(page)).toBeEnabled()
  await users.first().click()
  await expect(page).toHaveURL(/\/system\/users$/)
  await expect(drawer(page)).toBeHidden()
  await page.goBack()
  const close = await installNavigationStream(page, {
    pathname: '/dashboard',
    inherit: true,
    waitFor: 'activated',
  })
  try {
    await checkNavigation(page, '打开概览看板', 'activated')
  } finally {
    close()
  }
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.locator('[data-ai-mode="docked"]')).toBeVisible()
  await page.goBack()
  await expect(page.locator('[data-ai-mode="home"]')).toBeVisible()
  await page.goForward()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(drawer(page)).toBeHidden()
})

test('收到响应前断网可编辑原问题，延迟失败不覆盖下一条草稿', async ({ page }) => {
  await installAiApi(page, ['ai:use'])
  await page.goto('/dashboard')
  await openAssistant(page)
  let attempts = 0
  const pending = Promise.withResolvers<void>()
  await page.route('**/api/ai/chat', async (route) => {
    if (route.request().method() !== 'POST') {
      return route.fallback()
    }
    attempts++
    if (attempts === 2) {
      await pending.promise
    }
    await route.abort('internetdisconnected')
  })
  const input = prompt(page)
  const error = drawer(page).getByText('发送失败，请重试', { exact: true })
  await send(page, '帮我核对这周的记录')
  await expect(error).toBeVisible()
  await expect(input).toHaveValue('帮我核对这周的记录')
  expect(attempts).toBe(1)

  try {
    await input.press('Enter')
    await expect.poll(() => attempts).toBe(2)
    await expect(error).toBeHidden()
    await input.fill('这是另一条草稿')
  } finally {
    pending.resolve()
  }
  await expect(error).toBeVisible()
  await expect(input).toHaveValue('这是另一条草稿')
  expect(attempts).toBe(2)
})

test('本轮诊断在回放交接后可读，关闭重开仅显示隐藏提示', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read', 'role:read'])
  await page.goto('/dashboard')
  await openAssistant(page)
  const replay = page.waitForResponse(
    async (response) =>
      response.url().endsWith('/ai/listMessages') &&
      (await response.text()).includes('历史业务数据已隐藏'),
  )
  await send(page, '核实菜单权限')
  await replay
  const reply = drawer(page).getByText(/已回答 核实菜单权限/)
  await expect(prompt(page)).toBeEnabled()
  await expect(reply).toBeVisible()
  await closeAssistant(page)
  await openAssistant(page)
  await expect(drawer(page).getByText('历史业务数据已隐藏').first()).toBeVisible()
  await expect(reply).toHaveCount(0)
})

test('在窗口内撤权，已读到的诊断自动隐藏且不会因重新授权复现', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read', 'role:read'])
  await page.goto('/dashboard')
  await openAssistant(page)
  const checked = page.waitForResponse((response) => response.url().endsWith('/auth/me'))
  await send(page, '核实菜单权限')
  await checked
  const reply = drawer(page).getByText(/已回答 核实菜单权限/)
  await expect(reply).toBeVisible()
  await page.route(
    '**/api/rpc/admin/auth/me',
    (route) =>
      route.fulfill({
        headers: cors,
        json: { json: { ...ADMIN_PROFILE, permissions: ['ai:use', 'user:read'] } },
      }),
    { times: 1 },
  )
  await expect(drawer(page).getByText('历史业务数据已隐藏').first()).toBeVisible({ timeout: 4000 })
  await expect(reply).toHaveCount(0)
  await closeAssistant(page)
  await openAssistant(page)
  await expect(reply).toHaveCount(0)
  const fresh = page.waitForResponse((response) => response.url().endsWith('/auth/me'), {
    timeout: 5000,
  })
  await send(page, '核实菜单权限')
  await fresh
  await expect(reply).toBeVisible()
  await expect(drawer(page).getByText('历史业务数据已隐藏').first()).toBeVisible()
})

test('重新核权失去角色读取权限时不保留本轮诊断', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read', 'role:read'])
  await page.goto('/dashboard')
  await openAssistant(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      headers: cors,
      json: { json: { ...ADMIN_PROFILE, permissions: ['ai:use', 'user:read'] } },
    }),
  )
  const recheck = page.waitForResponse((response) => response.url().endsWith('/auth/me'))
  await send(page, '核实菜单权限')
  await recheck
  await expect(drawer(page).getByText('历史业务数据已隐藏').first()).toBeVisible()
  await expect(drawer(page).getByText(/已回答 核实菜单权限/)).toHaveCount(0)
})

test('普通回答不推荐无关追问，查询用户只推荐账号追问', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:read'])
  await page.goto('/dashboard')
  await openAssistant(page)
  await send(page, '普通问题')
  await expect(drawer(page).getByText(/已回答 普通问题/)).toBeVisible()
  await expect(drawer(page).getByText('解释统计中最值得关注的变化')).toHaveCount(0)
  await send(page, '查看卡片')
  await expect(drawer(page).getByText('按账号状态概括上面的结果')).toBeVisible()
  await expect(drawer(page).getByRole('cell', { name: '浏览器成员' })).toBeVisible()
  await expect(drawer(page).getByText('解释统计中最值得关注的变化')).toHaveCount(0)
})

test.describe('触屏输入框', () => {
  test.use({ hasTouch: true })
  test('点按灰字只填入草稿，窄屏仍可以关闭建议后自行输入', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 })
    await installAiApi(page, ['ai:use'])
    const prediction = '对比最近两个月的数据，按变化幅度列出前三项并简要解释可能原因'
    await page.route('**/api/rpc/admin/ai/listModels', (route) =>
      route.fulfill({
        headers: cors,
        json: { json: [{ ...models[0], supportsPredictions: true }] },
      }),
    )
    await page.route('**/api/rpc/admin/ai/predictMessage', (route) =>
      route.fulfill({ headers: cors, json: { json: { prediction } } }),
    )
    await page.goto('/system/users')
    await expect(page.getByRole('row', { name: /研发成员/ })).toBeVisible()
    await openAssistant(page)
    await send(page, '查看本月数据')
    const suggestion = drawer(page).getByText(prediction, { exact: true })
    await expect(suggestion).toBeVisible()
    const box = await suggestion.boundingBox()
    const toolbar = await drawer(page)
      .locator('[data-slot="input-group-addon"][data-align="block-end"]')
      .boundingBox()
    expect(box!.y + box!.height).toBeLessThanOrEqual(toolbar!.y)
    await suggestion.tap()
    await expect(prompt(page)).toHaveValue(prediction)
    expect(mock.calls).toHaveLength(1)
    await send(page, '继续')
    await drawer(page).getByRole('button', { name: '忽略建议' }).tap()
    await expect(prompt(page)).toBeFocused()
    await expect(prompt(page)).toHaveAttribute('placeholder', '输入你的问题')
  })
})

test('输入预测仅由服务端控制，支持拒绝单次建议、中文输入和取消在途请求', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ai_composer_predictions', 'false'))
  await installAiApi(page, ['ai:use', 'user:read'])
  const prediction = '对比最近两个月的数据，看看哪些指标变化最大'
  const late = Promise.withResolvers<void>()
  let calls = 0
  await page.route('**/api/rpc/admin/ai/listModels', (route) =>
    route.fulfill({ headers: cors, json: { json: [{ ...models[0], supportsPredictions: true }] } }),
  )
  await page.route('**/api/rpc/admin/ai/predictMessage', async (route) => {
    calls++
    expect(route.request().postDataJSON().json).toEqual({
      conversationId: ids.first,
      messageId: mock.messages.get(ids.first)?.[0]?.id,
      routeContext: { pathname: '/dashboard' },
    })
    if (calls === 4) {
      await late.promise
    }
    await route.fulfill({ headers: cors, json: { json: { prediction } } })
  })
  await page.goto('/dashboard')
  await openAssistant(page)
  const input = prompt(page)
  const accept = drawer(page).getByRole('button', { name: /采纳建议/ })
  expect(calls).toBe(0)
  await send(page, '查看卡片')
  await expect(input).toHaveAttribute('placeholder', prediction)
  await expect(input).toHaveValue('')
  await expect(drawer(page).getByText('按账号状态概括上面的结果')).toHaveCount(0)
  await expect(drawer(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled()
  await input.dispatchEvent('keydown', { key: 'Tab', isComposing: true })
  await expect(input).toHaveValue('')
  await input.press('Tab')
  await expect(input).toHaveValue(prediction)
  expect(mock.calls).toHaveLength(1)
  await send(page, '查看本月数据')
  await expect(accept).toBeVisible()
  await input.press('Escape')
  await expect(input).toHaveAttribute('placeholder', '输入你的问题')
  await send(page, '查看上月数据')
  await accept.click()
  await expect(input).toHaveValue(prediction)
  await expect(input).toBeFocused()
  await send(page, '继续分析')
  await expect.poll(() => calls).toBe(4)
  const aborted = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith('/ai/predictMessage'),
  )
  await input.fill('我自己的草稿')
  // 先放行拦截的响应，避免等待 Chromium 报告被暂停请求的取消事件时互相阻塞。
  late.resolve()
  await aborted
  await expect(input).toHaveValue('我自己的草稿')
  await input.clear()
  await expect(input).toHaveAttribute('placeholder', '输入你的问题')
  await expect(drawer(page).getByRole('button', { name: '输入预测' })).toHaveCount(0)
  await send(page, '最后一次')
  await expect(input).toHaveAttribute('placeholder', prediction)
  expect(calls).toBe(5)
})

test('窄屏单模型也能在输入框底部选择思考深度并随消息发送', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await installAiApi(page, ['ai:use'])
  await page.route('**/api/rpc/admin/ai/listModels', (route) =>
    route.fulfill({
      json: {
        json: [
          {
            id: 'deepseek-flash',
            label: 'deepseek-flash',
            providerName: 'DeepSeek',
            contextWindowTokens: 8192,
            supportsReasoning: true,
            supportsReasoningEffort: true,
            supportsTools: true,
            isDefault: true,
          },
        ],
      },
    }),
  )
  await page.goto('/system/users')
  await openAssistant(page)
  const toolbar = drawer(page).locator('[data-slot="input-group-addon"][data-align="block-end"]')
  const effort = toolbar.getByRole('button', { name: '思考深度：高' })
  await expect(toolbar.getByText('deepseek-flash')).toBeVisible()
  await expect(toolbar.getByRole('button', { name: '会话上下文已用 0%' })).toBeVisible()
  await expect(drawer(page).getByRole('button', { name: '附加当前页面' })).toHaveCount(0)
  const sendButton = toolbar.getByRole('button', { name: '发送', exact: true })
  await expect(sendButton).toBeDisabled()
  await effort.click()
  await expect(page.getByRole('menuitemradio', { name: '高', exact: true })).toBeChecked()
  await page.getByRole('menuitemradio', { name: '最高', exact: true }).click()
  const selected = toolbar.getByRole('button', { name: '思考深度：最高' })
  await expect(selected).toBeVisible()
  const [selectedBox, toolbarBox, sendBox] = await Promise.all([
    selected.boundingBox(),
    toolbar.boundingBox(),
    sendButton.boundingBox(),
  ])
  expect(selectedBox!.x + selectedBox!.width).toBeLessThan(sendBox!.x)
  expect(toolbarBox!.x + toolbarBox!.width - sendBox!.x - sendBox!.width).toBeCloseTo(10)

  await prompt(page).fill('请用最高思考深度回答')
  await sendButton.click()
  await expect(drawer(page).getByText(/已回答 请用最高思考深度回答/)).toBeVisible()
  expect(mock.calls[0]?.body).toMatchObject({ modelId: 'deepseek-flash', reasoningEffort: 'max' })

  const context = toolbar.getByRole('button', { name: '会话上下文已用 25%' })
  await context.hover()
  const progress = page.getByRole('progressbar', { name: '上下文已用' })
  await expect(progress).toHaveAttribute('aria-valuenow', '25')
  await expect(page.getByText('2,048 / 8,192')).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(progress).toBeHidden()
  await context.press('Enter')
  await expect(progress).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(progress).toBeHidden()
  await drawer(page).getByRole('button', { name: '新建对话', exact: true }).click()
  await expect(toolbar.getByRole('button', { name: '会话上下文已用 0%' })).toBeVisible()
})

test('无 AI 使用权限时命令面板隐藏助手及自由提问', async ({ page }) => {
  await installAiApi(page, ['ai:mutate', 'user:write'])
  await page.addInitScript(() => localStorage.setItem('layout_table_ai', 'true'))
  await page.goto('/system/users')
  await expect(page.getByRole('button', { name: '显示设置', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'AI Agent' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '打开 AI 助手', exact: true })).toHaveCount(0)
  const dialog = await openCommands(page)
  await expect(dialog.getByText('AI 助手', { exact: true })).toHaveCount(0)
  await dialog.getByRole('combobox').fill('查询用户')
  await expect(dialog.getByRole('option', { name: /向 AI 助手提问/ })).toHaveCount(0)
})

test('表格助手跟随偏好设置，在内容区内复用命令入口的会话', async ({ page }) => {
  await installAiApi(page, ['ai:use'])
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/system/users')
  const display = page.getByRole('button', { name: '显示设置', exact: true })
  const button = page.getByRole('button', { name: '打开 AI 助手', exact: true })
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const preference = settings.getByRole('switch', { name: '在表格中显示 AI 助手' })
  const panel = drawer(page)
  const tableContent = page.locator('[data-active-route] [data-slot="list-table-content"]')

  async function openTableSettings() {
    await page.keyboard.press('Control+,')
    await settings.getByRole('button', { name: '数据表格', exact: true }).click()
  }

  await expect(display).toBeVisible()
  await expect(button).toHaveCount(0)
  await openTableSettings()
  await expect(preference).not.toBeChecked()
  await preference.click()
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(button).toBeVisible()
  expect(
    await display.evaluate((element) => element.nextElementSibling?.getAttribute('aria-label')),
  ).toBe('打开 AI 助手')

  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  await expect(panel).toHaveAttribute('data-ai-mode', 'table')
  await expect(page.locator('[data-ai-dock]')).toHaveCount(0)
  const tableScroll = tableContent.locator('[data-slot="list-table-rows"]')
  await expect(tableContent.locator('[data-ai-mode="table"]')).toBeVisible()
  const tableBounds = (await tableScroll.boundingBox())!
  const panelBounds = (await panel.boundingBox())!
  expect(panelBounds.x).toBeGreaterThanOrEqual(tableBounds.x + tableBounds.width - 1)
  expect(Math.abs(panelBounds.y - tableBounds.y)).toBeLessThanOrEqual(1)

  await send(page, '从表格发起提问')
  await expect(panel.getByText(/已回答 从表格发起提问/)).toBeVisible()
  await openAssistant(page)
  await expect(panel).toHaveAttribute('data-ai-mode', 'docked')
  await expect(panel.getByText(/已回答 从表格发起提问/)).toBeVisible()
  await button.click()
  await expect(panel).toHaveAttribute('data-ai-mode', 'table')
  await expect(panel.getByText(/已回答 从表格发起提问/)).toBeVisible()

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(prompt(page)).toBeInViewport()
  await page.setViewportSize({ width: 1366, height: 900 })
  await openTableSettings()
  await settings.getByRole('button', { name: /页面滚动/ }).click()
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(panel).toHaveAttribute('data-ai-mode', 'table')
  await page.setViewportSize({ width: 390, height: 844 })
  const narrowTableBounds = (await tableScroll.boundingBox())!
  const narrowPanelBounds = (await panel.boundingBox())!
  expect(narrowPanelBounds.y).toBeGreaterThanOrEqual(narrowTableBounds.y + narrowTableBounds.height)
  expect(narrowPanelBounds.x + narrowPanelBounds.width).toBeLessThanOrEqual(390)
  await closeAssistant(page)
  await expect(button).toBeFocused()
  await button.click()
  await expect(panel).toBeInViewport()
  await closeAssistant(page)

  await page.setViewportSize({ width: 1366, height: 900 })
  await page.reload()
  await expect(button).toBeVisible()
  await button.click()
  await page.getByRole('link', { name: '系统参数' }).click()
  await expect(page).toHaveURL(/\/system\/params$/)
  await expect(panel).toBeHidden()

  await button.click()
  await openTableSettings()
  await preference.click()
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(button).toHaveCount(0)
  await expect(panel).toBeHidden()
})

test('常用 AI 指令置顶，其余排在普通指令之后，写指令预填后聚焦', async ({ page }) => {
  await installAiApi(
    page,
    ['ai:use', 'ai:mutate', 'user:write', 'notice:write'],
    ['user:read', 'param:read', 'param:write'],
  )
  await page.goto('/system/users')
  const dialog = await openCommands(page)
  const groups = dialog.getByRole('group')
  const featured = dialog.getByRole('group', { name: 'AI 助手', exact: true })
  const more = dialog.getByRole('group', { name: '更多 AI 指令' })
  await expect(groups.first()).toHaveAccessibleName('AI 助手')
  await expect(featured.getByRole('option')).toHaveText([
    '打开 AI 助手',
    /查询用户列表/,
    /查看个人看板概况/,
  ])
  await expect(groups.nth(-2)).toHaveAccessibleName('外观主题')
  await expect(groups.last()).toHaveAccessibleName('更多 AI 指令')
  await expect(more.getByRole('option', { name: /启用或停用用户.*需确认/ })).toBeVisible()
  await expect(more.getByRole('option', { name: /创建公告草稿.*需确认/ })).toBeVisible()
  await expect(more.getByRole('option', { name: /更新系统参数/ })).toBeVisible()
  await expect(dialog.getByRole('option', { name: /发起数据导出|查询角色列表/ })).toHaveCount(0)
  const input = dialog.getByRole('combobox')
  await input.fill('系统参数')
  await expect(dialog.getByRole('option').first()).toHaveText(/向 AI 助手提问/)
  const paramsPage = dialog.getByRole('option', { name: '系统参数', exact: true })
  await expect(paramsPage).toBeVisible()
  await input.press('ArrowDown')
  await expect(paramsPage).toHaveAttribute('aria-selected', 'true')
  await expect(groups.last()).toHaveAccessibleName('更多 AI 指令')
  await expect(more.getByRole('option', { name: /更新系统参数/ })).toBeVisible()
  await input.clear()
  await expect(groups.first()).toHaveAccessibleName('AI 助手')
  await expect(groups.last()).toHaveAccessibleName('更多 AI 指令')
  await more.getByRole('option', { name: /启用或停用用户/ }).click()
  await expect(prompt(page)).toHaveValue('请将用户【用户名】的状态设为【启用或停用】。')
  await expect(prompt(page)).toBeFocused()
  expect(mock.calls).toHaveLength(0)
})

test('跨源流首帧可靠续接，同策略模型传入目标 ID，跨策略新建后只发送新的内容', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:write'])
  await page.goto('/system/users')
  const menu = await openCommands(page)
  await expect(menu.getByRole('option', { name: /启用或停用用户/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await askFromCommands(page, '首轮用户提问')
  await expect(drawer(page).getByText(/已回答 首轮用户提问/)).toBeVisible()
  expect(mock.calls[0]?.body.conversationId).toBeUndefined()
  expect(mock.calls[0]?.raw.routeContext).toEqual({ pathname: '/system/users' })
  expect(mock.calls[0]?.raw.browserPageRead).toBe(true)
  if (crossOrigin) {
    expect(mock.calls[0]?.origin).toBe('http://localhost:4173')
    expect(mock.calls[0]?.cookie).toContain('verluma_mock_role=admin')
  }
  await chooseModel(page, '推理模型')
  await send(page, '同策略第二轮')
  await expect(drawer(page).getByText(/已回答 同策略第二轮/)).toBeVisible()
  expect(mock.calls[1]?.body).toMatchObject({
    modelId: 'stub-reasoning',
    conversationId: ids.first,
  })
  await chooseModel(page, '外部模型')
  await send(page, '旧外发内容标记')
  await expect(drawer(page).getByRole('alert')).toHaveText('此模型需要新建对话')
  expect(mock.calls[2]?.body).toMatchObject({
    modelId: 'stub-external',
    conversationId: ids.first,
  })
  await drawer(page).getByRole('button', { name: '新建对话', exact: true }).last().click()
  await expect(prompt(page)).toBeEmpty()
  await expect(drawer(page).getByText(/同策略第二轮|旧外发内容标记/)).toHaveCount(0)
  expect(mock.calls).toHaveLength(3)
  await send(page, '全新内容')
  await expect(drawer(page).getByText(/已回答 全新内容/)).toBeVisible()
  expect(mock.calls[3]?.raw).toEqual({
    trigger: 'submit-message',
    modelId: 'stub-external',
    message: { id: expect.any(String), text: '全新内容' },
    routeContext: { pathname: '/system/users' },
  })
})

test('流首事件缺失时从响应头续接同一会话', async ({ page }) => {
  await installAiApi(page, ['ai:use'])
  await page.goto('/dashboard')
  await askFromCommands(page, '仅响应头回退')
  await expect(drawer(page).getByText(/已回答 仅响应头回退/)).toBeVisible()
  await send(page, '响应头会话第二轮')
  await expect(drawer(page).getByText(/已回答 响应头会话第二轮/)).toBeVisible()
  expect(mock.calls[1]?.body.conversationId).toBe(ids.first)
})

test('会话历史分页后只挂载滚动区域附近的会话', async ({ page }) => {
  mock.conversationPageSize = 20
  mock.conversations = Array.from({ length: 40 }, (_, index) => ({
    ...detail(`0195b4e2-0000-7000-8000-${String(index).padStart(12, '0')}`),
    title: `测试会话 ${index + 1}`,
  }))
  await installAiApi(page, ['ai:use'])
  await page.goto('/dashboard')
  await openAssistant(page)
  await drawer(page).getByRole('button', { name: '历史会话' }).click()
  const first = page.getByRole('button', { name: /^测试会话 1\s/ })
  const last = page.getByRole('button', { name: /^测试会话 40\s/ })
  await expect(first).toBeVisible()
  await page.getByRole('textbox', { name: '搜索历史会话' }).press('Tab')
  await expect(first).toBeFocused()
  await page.getByRole('button', { name: '加载更多' }).click()
  await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0)
  await expect(last).toHaveCount(0)
  await page.locator('[data-slot="ai-history-scroll"]').evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(last).toBeVisible()
  await expect(first).toHaveCount(0)
})

test('从历史游标加载更早消息，并支持搜索、重命名、归档查看和软删除', async ({ page }) => {
  mock.conversations = [detail(ids.history), detail(ids.archived, 'archived')]
  await installAiApi(page, ['ai:use'])
  await page.goto('/dashboard')
  await openAssistant(page)
  await expect(drawer(page).getByText(/历史消息 35/)).toBeVisible()
  await expect(drawer(page).getByText('历史业务数据已隐藏')).toBeVisible()
  expect(mock.entered.indexOf('getConversation:')).toBeLessThan(
    mock.entered.indexOf('listMessages:'),
  )
  const scrolling = drawer(page).locator('[data-slot="ai-conversation-scroll"]')
  await scrolling.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(drawer(page).getByText(/历史消息 5\s/)).toBeAttached()
  expect(mock.entered).toContain('listMessages:older-than-6')
  await drawer(page).getByRole('button', { name: '历史会话' }).click()
  await page.getByRole('button', { name: '加载更多' }).click()
  await expect(page.getByRole('button', { name: /^归档会话/ })).toBeVisible()
  const search = page.getByRole('textbox', { name: '搜索历史会话' })
  await search.fill('历史')
  await expect(page.getByRole('button', { name: /^归档会话/ })).toHaveCount(0)
  await page.getByRole('button', { name: '重命名会话' }).click()
  await page.getByRole('textbox', { name: '会话名称' }).fill('新的会话名')
  await page.getByRole('button', { name: '确认', exact: true }).click()
  await expect(drawer(page).getByRole('button', { name: '历史会话' })).toContainText('新的会话名')
  await search.fill('归档')
  await page.getByRole('button', { name: /^归档会话/ }).click()
  await expect(prompt(page)).toBeDisabled()
  await expect(
    drawer(page).getByText('所属部门已变更，历史对话仅供查看，请点击新建对话'),
  ).toBeVisible()
  await drawer(page).getByRole('button', { name: '历史会话' }).click()
  await page.getByRole('textbox', { name: '搜索历史会话' }).fill('归档')
  await expect(page.getByRole('button', { name: '删除会话' })).toHaveCount(1)
  await page.getByRole('button', { name: '删除会话' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '确认' }).click()
  await expect(prompt(page)).toBeEnabled()
  expect(mock.conversations.map(({ id }) => id)).toEqual([ids.history])
})

test('窄屏 Sheet 行为、输入法和客户端跳转保留筛选条件', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await installAiApi(page, ['ai:use'])
  await page.goto('/system/users')
  await openAssistant(page)
  await expect(page.getByRole('dialog', { name: 'AI 助手' })).toBeVisible()
  await prompt(page).fill('输入法测试')
  await prompt(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
  expect(mock.calls).toHaveLength(0)
  await prompt(page).press('Shift+Enter')
  await expect(prompt(page)).toHaveValue('输入法测试\n')
  const history = Promise.withResolvers<void>()
  mock.historyHold = history.promise
  mock.release = history.resolve
  await send(page, '查看卡片')
  await expect(drawer(page).getByRole('cell', { name: '浏览器成员' })).toBeVisible()
  await expect(drawer(page).getByText('找到多个匹配部门。', { exact: true })).toHaveCount(1)
  await expect(drawer(page).getByText('请使用部门编码。')).toBeVisible()
  await drawer(page).getByRole('button', { name: '思考过程' }).click()
  await expect(drawer(page).getByText('先查询当前权限内的用户。')).toBeVisible()
  history.resolve()
  const close = await installNavigationStream(page, {
    ...activeUsers,
    search: { status: 'active', keyword: '成员' },
  })
  try {
    await checkNavigation(page, '打开筛选后的用户列表', 'list')
  } finally {
    close()
  }
  await closeAssistant(page)
  await expect(page).toHaveURL(/\/system\/users\?.*keyword=/)
  await expect(page).toHaveURL(/status=active/)
  await expect(drawer(page)).toBeHidden()
  await expect(page.getByRole('textbox', { name: /搜索/ }).first()).toHaveValue('成员')
})

// Playwright 的 fulfill 会一次性发送全部响应。单独用 HTTP 流等待真实页面回执，再按实际筛选回答。
type NavigationStep = Omit<
  NonNullable<z.output<typeof AiPageReadRequestSchema>['navigation']>,
  'conversationId' | 'activationId' | 'taskId' | 'callId'
> & { pathname?: string; hold?: Promise<void>; duplicate?: boolean }

async function installNavigationStream(page: Page, ...steps: (NavigationStep | null)[]) {
  type Result = z.output<typeof AiPageReadResponseSchema>['result']
  const receipts = new Map<string, (result: Result) => void>()
  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors).end()
      return
    }
    const buffers = []
    for await (const chunk of request) {
      buffers.push(chunk)
    }
    const input: unknown = JSON.parse(Buffer.concat(buffers).toString('utf8'))
    const reply = AiPageReadResponseSchema.safeParse(input)
    if (reply.success) {
      mock.pageReadResponses.push(reply.data)
      receipts.get(reply.data.requestId)?.(reply.data.result)
      response.writeHead(204, cors).end()
      return
    }
    const payload = chatResponse(input)
    const body = mock.calls.at(-1)!.body
    const step = steps.shift()
    response.writeHead(200, streamHeaders).write(payload.initial)
    if (!step) {
      payload.complete?.()
      response.end(payload.final)
      return
    }
    const { pathname = '/system/users', hold, duplicate, ...action } = step
    await hold
    const requestId = crypto.randomUUID()
    const receipt = Promise.withResolvers<Result>()
    receipts.set(requestId, receipt.resolve)
    const instruction = frame({
      type: 'data-page-read',
      transient: true,
      data: {
        field: 'filters',
        pathname,
        requestId,
        navigation: {
          taskId: body.message.id,
          conversationId: ids.first,
          callId: 'nav',
          activationId: crypto.randomUUID(),
          ...action,
        },
      },
    })
    response.write(duplicate ? instruction + instruction : instruction)
    const result = await receipt.promise
    receipts.delete(requestId)
    if (result.status === 'unavailable' && result.reason === 'scope') {
      response.write(
        frame({
          type: 'data-clarification',
          transient: true,
          data: { runId: ids.fresh, version: 1 },
        }),
      )
    }
    const answer =
      result.status === 'available'
        ? JSON.stringify(result.activeFilters ?? result.title)
        : '接续已停止'
    const message = mock.messages.get(ids.first)![0]!
    message.content = { visibility: 'visible', parts: [{ type: 'text', text: answer }] }
    response.end(
      [
        { type: 'text-delta', id: 'text', delta: answer },
        { type: 'text-end', id: 'text' },
        { type: 'finish' },
        '[DONE]' as const,
      ]
        .map(frame)
        .join(''),
    )
  }
  const server = createServer((request, response) => {
    void respond(request, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, 'localhost', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('无法监听导航测试端口')
  }
  let closed = false
  await page.route('**/api/ai/chat', (route) =>
    closed
      ? route.fallback()
      : route.continue({ url: `http://localhost:${address.port}/api/ai/chat` }),
  )
  return () => {
    closed = true
    for (const resolve of receipts.values()) {
      resolve({ status: 'unavailable' })
    }
    server.closeAllConnections()
    server.close()
  }
}

for (const width of [1440, 390]) {
  for (const inherit of [false, true]) {
    const scope = inherit ? '当前列表里' : '所有可见'
    test(`同一条消息跨页接续，${width} 宽度核对${scope}的停用用户`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 })
      await installAiApi(page, ['ai:use', 'user:write'])
      const close = await installNavigationStream(page, {
        inherit,
        waitFor: inherit ? 'list' : 'filters',
        search: { status: 'disabled', ...(!inherit && { view: 'all' }) },
      })
      const gate = Promise.withResolvers<void>()
      const queries: Record<string, unknown>[] = []
      const departmentId = MEMBER_PROFILE.department.id
      try {
        await page.addInitScript(
          ({ key, departmentId }) => {
            localStorage.setItem(
              key,
              JSON.stringify({
                defaultName: '部门 A',
                views: [
                  {
                    name: '部门 A',
                    departmentId,
                    departmentLabel: '部门 A',
                    display: { hiddenColumns: [] },
                  },
                ],
              }),
            )
          },
          { key: `admin.saved-views.v1:${ADMIN_PROFILE.user.id}:users`, departmentId },
        )
        await page.route('**/api/rpc/admin/users/list', async (route) => {
          queries.push(route.request().postDataJSON().json)
          await gate.promise
          await route.fallback()
        })
        await page.goto('/ai-agent')
        const composer = page
          .locator('[data-ai-mode="home"]')
          .getByRole('textbox', { name: '输入你的问题' })
        await composer.fill(
          `打开用户管理，筛选${scope}的停用用户，${inherit ? '等加载完成后' : ''}告诉我页面现在用了哪些筛选条件`,
        )
        await composer.press('Enter')
        await expect(page).toHaveURL(/\/system\/users\?.*status=disabled/)
        await expect(drawer(page)).toBeVisible()
        await expect.poll(() => queries.length).toBeGreaterThan(0)
        if (inherit) {
          await expect(
            page.getByRole('combobox', { name: '全部状态', includeHidden: true }),
          ).toHaveText('停用')
          expect(mock.pageReadResponses).toHaveLength(0)
          gate.resolve()
        }
        await expect.poll(() => mock.pageReadResponses.length, { timeout: 16_000 }).toBe(1)
        gate.resolve()
        const expected = {
          status: 'disabled',
          ...(inherit && isPermission('department:read') && { departmentId }),
        }
        expect(mock.pageReadResponses[0]?.result).toEqual({
          status: 'available',
          pathname: '/system/users',
          title: '用户管理',
          activeFilters: expected,
        })
        expect(mock.pageReadResponses[0]?.navigation).toMatchObject({
          taskId: mock.calls[0]?.body.message.id,
          ready: inherit ? 'list' : 'filters',
        })
        for (const query of queries) {
          expect(query).toMatchObject(expected)
          if (!inherit) {
            expect(query).not.toHaveProperty('departmentId')
          }
        }
        if (!inherit) {
          await expect(page).toHaveURL(/view=all/)
        }
        await expect(drawer(page).getByText(/"status":"disabled"/)).toBeVisible()
        expect(mock.calls).toHaveLength(1)
        expect(mock.decisions).toHaveLength(0)
      } finally {
        gate.resolve()
        close()
      }
    })
  }
}

const activeUsers = { inherit: true, waitFor: 'list', search: { status: 'active' } } as const
const departmentId = MEMBER_PROFILE.department.id

async function installUserLists(
  page: Page,
  options: { defaults?: boolean; fail?: boolean; wrongPage?: boolean; extraDisabled?: number } = {},
) {
  await installAiApi(page, ['ai:use', 'user:write'])
  if (options.defaults) {
    await page.addInitScript(
      ({ key, departmentId }) => {
        localStorage.setItem(
          key,
          JSON.stringify({
            defaultName: '研发中心',
            views: [
              {
                name: '研发中心',
                departmentId,
                status: 'disabled',
                display: { hiddenColumns: [] },
              },
            ],
          }),
        )
      },
      { key: `admin.saved-views.v1:${ADMIN_PROFILE.user.id}:users`, departmentId },
    )
  }
  const users = Array.from({ length: 12 + (options.extraDisabled ?? 0) }, (_, i) => ({
    ...MEMBER_PROFILE.user,
    id: crypto.randomUUID(),
    name: '样本' + i,
    username: 'sample' + i,
    departmentId: i < 3 || i >= 11 ? departmentId : ADMIN_PROFILE.department.id,
    status: i >= 11 ? 'disabled' : 'active',
    isSuperAdmin: false,
    roleIds: [],
    departmentIds: [],
    memberships: [],
    roleBindings: [],
    roleCodes: MEMBER_PROFILE.roles,
    updatedAt: timestamp,
  }))
  mock.activeUsers = users
    .filter((user) => user.status === 'active')
    .map(({ id, name, status }) => ({ id, name, status }))
  const queries: Record<string, unknown>[] = []
  const writes: string[] = []
  page.on('request', (request) => {
    if (/\/api\/rpc\/admin\/(users|proposals)\/(?!(list|capabilities)$)/.test(request.url())) {
      writes.push(request.url())
    }
  })
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    const input = route.request().postDataJSON().json
    queries.push(input)
    const { status, keyword, departmentId, page, pageSize } = input
    if (options.fail && status === 'active') {
      return route.fulfill({
        headers: cors,
        status: 400,
        json: { json: { defined: true, code: 'BAD_REQUEST', status: 400, message: '加载失败' } },
      })
    }
    const matches = users.filter(
      (user) =>
        (!departmentId || user.departmentId === departmentId) &&
        (!keyword || user.name.includes(keyword)) &&
        (!status || user.status === status),
    )
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          items: matches.slice((page - 1) * pageSize, page * pageSize),
          pagination: {
            page: options.wrongPage && status === 'active' ? 2 : page,
            pageSize,
            total: matches.length,
            totalPages: Math.ceil(matches.length / pageSize),
          },
        },
      },
    })
  })
  return { queries, writes, rows: page.getByRole('checkbox', { name: /^选择用户 样本/ }) }
}

async function checkNavigation(page: Page, text: string, ready: string) {
  const index = mock.pageReadResponses.length
  await send(page, text)
  await expect.poll(() => mock.pageReadResponses[index]?.navigation?.ready).toBe(ready)
  await expect(drawer(page).getByRole('button', { name: '停止生成' })).toBeHidden()
  return mock.pageReadResponses[index]!.result
}

test('U01 对话后跨页筛选，再次筛选不重复跳转或写入', async ({ page }) => {
  const { queries, writes, rows } = await installUserLists(page)
  const close = await installNavigationStream(page, null, activeUsers, activeUsers)
  try {
    await page.goto('/dashboard')
    await openAssistant(page)
    await send(page, '查启用账号')
    await expect(drawer(page).getByRole('cell', { name: '样本0', exact: true })).toBeVisible()
    await expect(page).toHaveURL(/\/dashboard$/)
    expect(queries).toHaveLength(0)
    await checkNavigation(page, '帮我从页面中筛选', 'list')
    await expect(page).toHaveURL(/\/system\/users\?.*status=active/)
    await expect(rows).toHaveCount(11)
    expect(queries).toEqual([{ page: 1, pageSize: 20, status: 'active' }])
    const length = await page.evaluate(() => history.length)
    await checkNavigation(page, '我要你帮我筛选', 'list')
    expect(await page.evaluate(() => history.length)).toBe(length)
    expect(queries).toHaveLength(1)
    expect(writes).toEqual([])
    expect(mock.decisions).toEqual([])
  } finally {
    close()
  }
})

test('U02 模型仅查询时保留手工选择和查询', async ({ page }) => {
  const { queries, writes, rows } = await installUserLists(page)
  const close = await installNavigationStream(page, null)
  try {
    await page.goto('/system/users?status=disabled')
    await rows.first().check()
    await openAssistant(page)
    await expect(drawer(page).getByRole('button', { name: '仅回答', exact: true })).toHaveCount(0)
    await send(page, '只在聊天里列出启用用户')
    await expect(drawer(page).getByRole('cell', { name: '样本0', exact: true })).toBeVisible()
    expect(mock.calls[0]?.raw).not.toHaveProperty('answerOnly')
    expect(mock.calls[0]?.raw).toMatchObject({ pageProtocol: 2 })
    expect(mock.pageReadResponses).toHaveLength(0)
    await expect(page).toHaveURL(/status=disabled/)
    await expect(rows.first()).toBeChecked()
    expect(queries).toEqual([{ page: 1, pageSize: 20, status: 'disabled' }])
    expect(writes).toEqual([])
  } finally {
    close()
  }
})

test('U14 重复页面指令只执行一次、回执一次', async ({ page }) => {
  const { queries, rows } = await installUserLists(page)
  const close = await installNavigationStream(page, { ...activeUsers, duplicate: true })
  try {
    await page.goto('/dashboard')
    await openAssistant(page)
    const length = await page.evaluate(() => history.length)
    await checkNavigation(page, '在用户管理中筛选启用用户', 'list')
    await expect(rows).toHaveCount(11)
    expect(queries).toHaveLength(1)
    expect(mock.pageReadResponses).toHaveLength(1)
    expect(await page.evaluate(() => history.length)).toBe(length + 1)
  } finally {
    close()
  }
})

test('U03 原地筛选保留当前部门、排序和每页条数，回第一页', async ({ page }) => {
  test.skip(!isPermission('department:read'))
  // 部门内共 51 人，第二页是真实可恢复的页面；空的越界页会自动回退。
  const { queries, rows } = await installUserLists(page, { extraDisabled: 47 })
  const close = await installNavigationStream(page, activeUsers)
  try {
    await page.goto(
      `/system/users?departmentId=${departmentId}&page=2&pageSize=50&sortBy=name&sortOrder=asc`,
    )
    await expect(rows).toHaveCount(1)
    await openAssistant(page)
    await checkNavigation(page, '不用跳转，直接在当前页筛选启用账号', 'list')
    expect(queries.at(-1)).toEqual({
      page: 1,
      pageSize: 50,
      departmentId,
      sortBy: 'name',
      sortOrder: 'asc',
      status: 'active',
    })
    await expect(rows).toHaveCount(3)
    await drawer(page).getByRole('button', { name: '撤销本次筛选' }).click()
    // 回到缓存的第二页时不一定重新请求，检查实际路由和表格。
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('page') === '2' &&
        url.searchParams.get('pageSize') === '50' &&
        url.searchParams.get('departmentId') === departmentId &&
        !url.searchParams.has('status') &&
        url.searchParams.get('sortBy') === 'name' &&
        url.searchParams.get('sortOrder') === 'asc',
    )
    await expect(rows).toHaveCount(1)
    await expect(drawer(page).getByRole('button', { name: '撤销本次筛选' })).toBeHidden()
  } finally {
    close()
  }
})

test('U04 只打开用户管理保留原视图，看板无需列表回执', async ({ page }) => {
  const { rows } = await installUserLists(page)
  const activate = { inherit: true, waitFor: 'activated' } as const
  const close = await installNavigationStream(
    page,
    { ...activate, pathname: '/dashboard' },
    activate,
  )
  try {
    await page.goto('/system/users?status=disabled')
    await expect(rows).toHaveCount(1)
    await openAssistant(page)
    expect(await checkNavigation(page, '打开概览', 'activated')).toMatchObject({
      pathname: '/dashboard',
    })
    await expect(page).toHaveURL(/\/dashboard$/)
    expect(await checkNavigation(page, '打开用户管理，别筛选', 'activated')).toEqual({
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
    })
    await expect(page).toHaveURL(/status=disabled/)
    await expect(rows).toHaveCount(1)
  } finally {
    close()
  }
})

test('U06 默认部门冲突不跳转，明确保留部门后跨页为 3 人，所有可见 11 人', async ({ page }) => {
  test.skip(!isPermission('department:read'))
  const { queries, rows } = await installUserLists(page, { defaults: true })
  const close = await installNavigationStream(
    page,
    { ...activeUsers, inherit: false },
    activeUsers,
    {
      inherit: false,
      waitFor: 'list',
      search: { view: 'all', status: 'active' },
    },
  )
  try {
    await page.goto('/dashboard')
    await openAssistant(page)
    expect(await checkNavigation(page, '把刚才结果放到用户管理', 'unavailable')).toEqual({
      status: 'unavailable',
      reason: 'scope',
    })
    await expect(page).toHaveURL(/\/dashboard$/)
    expect(queries).toHaveLength(0)
    expect(await checkNavigation(page, '保留现在的范围', 'list')).toMatchObject({
      activeFilters: { departmentId, status: 'active' },
    })
    expect(mock.calls[1]?.body.clarification).toEqual({ runId: ids.fresh, version: 1 })
    expect(mock.calls[1]?.body.pageView).toEqual(mock.calls[0]?.body.pageView)
    await expect(rows).toHaveCount(3)
    expect(queries).toEqual([{ page: 1, pageSize: 20, departmentId, status: 'active' }])
    await checkNavigation(page, '在用户管理筛选所有可见的启用用户', 'list')
    expect(mock.calls[2]?.body.clarification).toBeUndefined()
    await expect(rows).toHaveCount(11)
    expect(queries.at(-1)).toEqual({ page: 1, pageSize: 20, status: 'active' })
  } finally {
    close()
  }
})

test('U07 即使目标是空视图，明确要求先确认范围时也不跳页', async ({ page }) => {
  const { queries, rows } = await installUserLists(page)
  const close = await installNavigationStream(
    page,
    { ...activeUsers, inherit: false, confirmScope: true },
    activeUsers,
  )
  try {
    await page.goto('/dashboard')
    await openAssistant(page)
    expect(
      await checkNavigation(page, '把启用用户放到用户管理，先确认范围', 'unavailable'),
    ).toEqual({ status: 'unavailable', reason: 'scope' })
    expect(queries).toHaveLength(0)
    await expect(page).toHaveURL(/\/dashboard$/)
    await checkNavigation(page, '当前列表', 'list')
    expect(mock.calls[1]?.body.clarification).toEqual({ runId: ids.fresh, version: 1 })
    await expect(rows).toHaveCount(11)
  } finally {
    close()
  }
})

for (const all of [false, true]) {
  const choice = all ? '所有可见用户' : '当前列表'
  test(`${all ? 'U07' : 'U08'} 同页澄清后沿用任务指针和视图，按「${choice}」等待列表`, async ({
    page,
  }) => {
    test.skip(!isPermission('department:read'))
    const { queries, rows } = await installUserLists(page, { defaults: true })
    const close = await installNavigationStream(
      page,
      null,
      { ...activeUsers, inherit: false },
      all
        ? { inherit: false, waitFor: 'list', search: { view: 'all', status: 'active' } }
        : activeUsers,
    )
    try {
      await page.goto('/system/users')
      await expect(rows).toHaveCount(1)
      await openAssistant(page)
      await send(page, '查启用账号')
      await expect(drawer(page).getByRole('cell', { name: '样本0', exact: true })).toBeVisible()
      expect(await checkNavigation(page, '把刚才结果放到页面', 'unavailable')).toEqual({
        status: 'unavailable',
        reason: 'scope',
      })
      expect(queries).toHaveLength(1)
      await expect(rows).toHaveCount(1)
      const filters = { ...(!all && { departmentId }), status: 'active' }
      expect(await checkNavigation(page, choice, 'list')).toMatchObject({ activeFilters: filters })
      expect(mock.calls[2]?.body.clarification).toEqual({ runId: ids.fresh, version: 1 })
      expect(mock.calls[1]?.body.pageView?.tabId).toBeTruthy()
      expect(mock.calls[2]?.body.pageView).toEqual(mock.calls[1]?.body.pageView)
      expect(queries.at(-1)).toEqual({ page: 1, pageSize: 20, ...filters })
      await expect(rows).toHaveCount(all ? 11 : 3)
    } finally {
      close()
    }
  })
}

test('U10 仅清状态保留部门，清空全部刷新也不套回默认视图', async ({ page }) => {
  test.skip(!isPermission('department:read'))
  const { queries, rows } = await installUserLists(page, { defaults: true })
  const close = await installNavigationStream(
    page,
    { inherit: true, waitFor: 'list', clear: ['status'] },
    {
      inherit: false,
      waitFor: 'list',
      search: { view: 'all' },
    },
  )
  try {
    await page.goto('/system/users')
    await expect(rows).toHaveCount(1)
    await openAssistant(page)
    expect(await checkNavigation(page, '清除状态', 'list')).toMatchObject({
      activeFilters: { departmentId },
    })
    await expect(rows).toHaveCount(4)
    expect(await checkNavigation(page, '清除全部条件', 'list')).toMatchObject({ activeFilters: {} })
    await expect(page).toHaveURL(/view=all/)
    await page.reload()
    await expect(rows).toHaveCount(12)
    expect(queries.at(-1)).toEqual({ page: 1, pageSize: 20 })
  } finally {
    close()
  }
})

for (const wrongPage of [false, true]) {
  test(`U13 已应用条件但列表${wrongPage ? '返回错误页码' : '请求失败'}，只确认筛选`, async ({
    page,
  }) => {
    const { rows } = await installUserLists(page, { fail: !wrongPage, wrongPage })
    const gate = Promise.withResolvers<void>()
    await page.route('**/api/rpc/admin/users/list', async (route) => {
      if (route.request().postDataJSON().json.status === 'active') {
        await gate.promise
      }
      await route.fallback()
    })
    const close = await installNavigationStream(page, activeUsers)
    try {
      await page.goto('/system/users?status=disabled')
      await expect(rows).toHaveCount(1)
      await openAssistant(page)
      await send(page, '筛选启用用户')
      await expect(page).toHaveURL(/status=active/)
      await expect(page.getByRole('checkbox', { name: '选择用户 样本11' })).toBeVisible()
      expect(mock.pageReadResponses).toHaveLength(0)
      gate.resolve()
      await expect
        .poll(() => mock.pageReadResponses[0])
        .toMatchObject({
          navigation: { ready: 'filters' },
          result: { status: 'available', activeFilters: { status: 'active' } },
        })
    } finally {
      gate.resolve()
      close()
    }
  })
}

test('U12 发送后手工打开表单并编辑，迟到的页面操作失效', async ({ page }) => {
  const { queries } = await installUserLists(page)
  const gate = Promise.withResolvers<void>()
  const close = await installNavigationStream(page, { ...activeUsers, hold: gate.promise })
  try {
    await page.goto('/system/users')
    await openAssistant(page)
    await send(page, '帮我筛选启用用户')
    await expect.poll(() => mock.calls.length).toBe(1)
    await page.getByRole('button', { name: '新建用户', exact: true }).click()
    const input = page
      .getByRole('dialog', { name: '新建用户' })
      .getByRole('textbox', { name: '姓名', exact: true })
    await input.fill('测试草稿')
    gate.resolve()
    await expect.poll(() => mock.pageReadResponses[0]?.navigation?.ready).toBe('unavailable')
    await expect(input).toHaveValue('测试草稿')
    expect(queries.some((query) => query.status)).toBe(false)
  } finally {
    gate.resolve()
    close()
  }
})

test('U12 发送后接管搜索或选中用户，迟到的筛选不能覆盖', async ({ page }) => {
  const { rows, queries } = await installUserLists(page)
  const gate = Promise.withResolvers<void>()
  const close = await installNavigationStream(
    page,
    { ...activeUsers, hold: gate.promise },
    activeUsers,
  )
  try {
    await page.goto('/system/users')
    await expect(rows).toHaveCount(12)
    await openAssistant(page)
    await send(page, '帮我筛选启用用户')
    await expect.poll(() => mock.calls.length).toBe(1)
    await page.getByRole('textbox', { name: /搜索姓名/ }).fill('样本1')
    gate.resolve()
    await expect.poll(() => mock.pageReadResponses[0]?.navigation?.ready).toBe('unavailable')
    await expect(rows).toHaveCount(3)
    await rows.first().check()
    await checkNavigation(page, '将状态换成启用', 'unavailable')
    await expect(rows.first()).toBeChecked()
    expect(queries.some((query) => query.status)).toBe(false)
  } finally {
    gate.resolve()
    close()
  }
})

const listPages = [
  {
    path: 'roles',
    rpc: 'roles/list',
    row: { dataScope: 'ALL', permissions: [], customDepartmentIds: [], scopeOverrides: [] },
  },
  { path: 'dicts', rpc: 'dicts/list', row: { sortOrder: 1, isPublic: false } },
  { path: 'params', rpc: 'params/list', row: { key: 'test', value: 'value', valueType: 'string' } },
  {
    path: 'departments',
    rpc: 'departments/list',
    row: { parentId: null, ancestors: '/', sortOrder: 0, leaders: [] },
  },
  {
    path: 'audit-logs',
    rpc: 'auditLogs/list',
    row: { actorName: '样本', action: 'dict.create', resourceType: 'dict_type' },
  },
  {
    path: 'audit-logs',
    rpc: 'auditLogs/listLoginLogs',
    search: 'tab=login&loginStatus=failed',
    filters: { status: 'failed' },
    row: { username: '样本', status: 'failed', eventType: 'login_failed' },
  },
  {
    path: 'notices',
    rpc: 'notices/list',
    search: 'noticeType=maintenance&noticeStatus=draft',
    filters: { noticeType: 'maintenance', status: 'draft' },
    row: { title: '样本', targetScope: 'all', status: 'draft', noticeType: 'maintenance' },
  },
  {
    path: 'webhooks',
    rpc: 'ops/listWebhookEvents',
    search: 'provider=demo&webhookStatus=failed',
    filters: { provider: 'demo', status: 'failed' },
    row: { provider: 'demo', status: 'failed', eventId: '样本', receivedAt: timestamp },
  },
]
for (const { path, rpc, search, filters, row } of listPages) {
  test(`列表接入 ${rpc} 仅改关键词，保留原条件并等待真实行`, async ({ page }) => {
    test.skip(path === 'departments' && !isPermission('department:read'))
    test.skip(path === 'notices' && !isPermission('notice:read'))
    test.skip(path === 'webhooks' && !isPermission('ops:read'))
    const pathname = '/system/' + path
    await installAiApi(page, ['ai:use', ...['notice:read'].filter(isPermission)])
    const queries: Record<string, unknown>[] = []
    await page.route('**/api/rpc/admin/' + rpc, async (route) => {
      const input = route.request().postDataJSON().json
      queries.push(input)
      const items =
        input.keyword === '样本'
          ? [
              {
                id: ids.first,
                name: '样本',
                status: 'active',
                code: 'sample',
                createdAt: timestamp,
                updatedAt: timestamp,
                ...row,
              },
            ]
          : []
      await route.fulfill({
        headers: cors,
        json: {
          json: {
            items,
            pagination: {
              page: input.page,
              pageSize: input.pageSize,
              total: items.length,
              totalPages: 1,
            },
          },
        },
      })
    })
    const close = await installNavigationStream(page, {
      pathname,
      inherit: true,
      waitFor: 'list',
      search: { keyword: '样本' },
    })
    try {
      await page.goto(pathname + (search ? '?' + search : ''))
      await openAssistant(page)
      const result = await checkNavigation(page, '按样本筛选', 'list')
      const expected = { keyword: '样本', ...filters }
      expect(queries.at(-1)).toMatchObject(expected)
      await expect(page).toHaveURL(
        (url) => url.pathname === pathname && url.searchParams.get('keyword') === '样本',
      )
      expect(result).toEqual(
        expect.objectContaining({
          pathname,
          activeFilters: rpc === 'auditLogs/listLoginLogs' ? { keyword: '样本' } : expected,
        }),
      )
      await expect(
        page.locator('[data-active-route]').getByText('样本', { exact: true }),
      ).toHaveCount(1)
    } finally {
      close()
    }
  })
}

test('助手按需读取跳转后的当前页筛选，追问时获取最新值', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await installAiApi(page, ['ai:use', 'user:write'])
  await page.goto('/dashboard')
  await openAssistant(page)
  const close = await installNavigationStream(page, {
    inherit: true,
    waitFor: 'list',
    search: { status: 'disabled' },
  })
  try {
    await checkNavigation(page, '打开用户管理页，筛选已停用的用户', 'list')
  } finally {
    close()
  }
  await expect(page).toHaveURL(/\/system\/users\?status=disabled$/)
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveText('停用')

  const keyword = page.getByRole('textbox', { name: /搜索姓名/ })
  await keyword.fill('手动更新的关键词')
  await askForPage(
    page,
    '我现在这个页面用了哪些筛选条件？',
    { field: 'filters' },
    {
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
      activeFilters: { keyword: '手动更新的关键词', status: 'disabled' },
    },
  )
  await keyword.clear()
  await askForPage(
    page,
    '现在呢',
    { field: 'filters' },
    {
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
      activeFilters: { status: 'disabled' },
    },
  )
})

test('长会话标题在桌面侧栏和窄屏抽屉单行省略，保留顶部操作', async ({ page }) => {
  const title = '查一下已启用的用户，列出前 5 个的姓名、用户名和状态，再告诉我总共有多少条。'
  mock.conversations = [{ ...detail(ids.history), title }]
  await page.setViewportSize({ width: 1440, height: 900 })
  await installAiApi(page, ['ai:use'])
  await page.goto('/system/users')
  await openAssistant(page)
  const panel = drawer(page)
  const history = panel.getByRole('button', { name: '历史会话' })
  await history.click()
  await page.getByRole('button', { name: new RegExp(`^${title}`) }).click()
  const label = history.getByText(title, { exact: true })
  const conversation = panel.locator('[data-slot="message-scroller-content"]')
  const close = panel.getByRole('button', { name: '关闭', exact: true })
  const create = panel.getByRole('button', { name: '新建对话' })
  const expectTitleToFit = async () => {
    await expect(label).toBeVisible()
    await expect(label).toHaveCSS('white-space', 'nowrap')
    await expect(label).toHaveCSS('text-overflow', 'ellipsis')
    expect(await label.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    const [panelBox, historyBox, createBox, closeBox, labelBox, conversationLeft] =
      await Promise.all([
        panel.boundingBox(),
        history.boundingBox(),
        create.boundingBox(),
        close.boundingBox(),
        label.boundingBox(),
        conversation.evaluate(
          (element) =>
            element.getBoundingClientRect().left +
            Number.parseFloat(getComputedStyle(element).paddingLeft),
        ),
      ])
    expect(labelBox!.x).toBe(conversationLeft)
    expect(historyBox!.x + historyBox!.width).toBeLessThanOrEqual(createBox!.x)
    expect(createBox!.x + createBox!.width).toBeLessThanOrEqual(closeBox!.x)
    expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width)
  }
  await expectTitleToFit()
  await page.setViewportSize({ width: 320, height: 900 })
  await expectTitleToFit()
  await closeAssistant(page)
})

test('AI 面板可从边缘拖拽调宽并切换悬浮或嵌入', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 })
  await installAiApi(page, ['ai:use'])
  await page.goto('/system/users')
  await expect(page.getByRole('row', { name: /研发成员/ })).toBeVisible()
  const shell = page.locator('[data-slot="admin-shell"]')
  const fullWidth = (await shell.boundingBox())!.width
  const search = shell.getByRole('button', { name: '快捷指令和快捷搜索' })
  const searchText = search.getByText('快捷指令…', { exact: true })

  await openAssistant(page)
  const panel = drawer(page)
  await expect(panel).toHaveAttribute('data-ai-mode', 'docked')
  await expect(panel).toHaveCSS('width', '420px')
  await expect(shell).toHaveCSS('width', `${fullWidth - 420}px`)
  await expect(searchText).toBeVisible()
  const resize = panel.getByRole('button', { name: '调整 AI 助手宽度', exact: true })
  const edge = (await resize.boundingBox())!
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 80)
  await page.mouse.down()
  await page.mouse.move(edge.x + edge.width / 2 - 140, edge.y + 80, { steps: 5 })
  await expect(panel).toHaveCSS('width', '560px')
  await expect(shell).toHaveCSS('width', `${fullWidth - 560}px`)
  await expect(searchText).toBeHidden()
  await expect(search).toHaveCSS('width', '32px')
  const bell = shell.getByRole('button', { name: '消息中心' })
  const bellIconWidth = await bell.locator('svg').evaluate((icon) => getComputedStyle(icon).width)
  const bellStyle = await bell.evaluate((button) => {
    const { backgroundColor, borderTopColor } = getComputedStyle(button)
    return { backgroundColor, borderTopColor }
  })
  await expect(search.locator('svg')).toHaveCSS('width', bellIconWidth)
  await expect(search).toHaveCSS('background-color', bellStyle.backgroundColor)
  await expect(search).toHaveCSS('border-top-color', bellStyle.borderTopColor)
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 80, { steps: 5 })
  await expect(searchText).toBeVisible()
  await page.mouse.move(edge.x + edge.width / 2 - 140, edge.y + 80, { steps: 5 })
  await page.mouse.up()
  await search.click()
  await expect(page.getByRole('dialog', { name: '快捷搜索' })).toBeVisible()
  await page.keyboard.press('Escape')
  await resize.press('ArrowLeft')
  await expect(panel).toHaveCSS('width', '576px')
  await prompt(page).fill('保留输入草稿')

  await panel.getByRole('button', { name: '取消固定，切换为悬浮面板' }).click()
  await expect(panel).toHaveAttribute('data-ai-mode', 'floating')
  await expect(shell).toHaveCSS('width', `${fullWidth}px`)
  await expect(searchText).toBeVisible()
  const origin = (await panel.boundingBox())!
  const header = panel.locator('[data-slot="sheet-header"]')
  const handle = (await header.boundingBox())!
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2 - 120, handle.y + handle.height / 2 + 48, {
    steps: 5,
  })
  await page.mouse.up()
  const moved = (await panel.boundingBox())!
  expect(moved.x).toBe(origin.x - 120)
  expect(moved.y).toBe(origin.y + 48)
  expect(moved.width).toBe(origin.width)

  const before = (await panel.boundingBox())!
  expect(await resize.evaluate((handle) => getComputedStyle(handle, '::after').content)).toBe(
    'none',
  )
  const floatingEdge = (await resize.boundingBox())!
  const edgeX = floatingEdge.x + floatingEdge.width / 2
  const edgeY = floatingEdge.y + 80
  await page.mouse.move(edgeX, edgeY)
  await page.mouse.down()
  await page.mouse.move(edgeX + 40, edgeY, { steps: 5 })
  await page.mouse.up()
  await expect(panel).toHaveCSS('width', '536px')
  await expect(shell).toHaveCSS('width', `${fullWidth}px`)
  const after = (await panel.boundingBox())!
  expect(after.x + after.width).toBe(before.x + before.width)
  expect(after.y).toBe(before.y)
  await expect(prompt(page)).toHaveValue('保留输入草稿')

  await panel.getByRole('button', { name: '历史会话' }).click()
  await expect(page.getByRole('textbox', { name: '搜索历史会话' })).toBeVisible()
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1024, height: 720 })
  const bounded = (await panel.boundingBox())!
  expect(bounded.x).toBeGreaterThanOrEqual(0)
  expect(bounded.y + bounded.height).toBeLessThanOrEqual(720)
  await page.setViewportSize({ width: 1600, height: 960 })

  await panel.getByRole('button', { name: '固定到右侧' }).click()
  await expect(panel).toHaveAttribute('data-ai-mode', 'docked')
  await expect(panel).toHaveCSS('width', '536px')
  await expect(shell).toHaveCSS('width', `${fullWidth - 536}px`)

  await page.setViewportSize({ width: 1024, height: 960 })
  await expect(panel).toHaveCSS('width', '512px')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)

  await page.setViewportSize({ width: 1600, height: 960 })
  await closeAssistant(page)
  await expect(shell).toHaveCSS('width', `${fullWidth}px`)
})

test('AI 悬浮面板可以调整高度和对角尺寸', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await installAiApi(page, ['ai:use'])
  await page.goto('/system/users')
  await openAssistant(page)
  const panel = drawer(page)
  await panel.getByRole('button', { name: '取消固定，切换为悬浮面板' }).click()
  const initial = (await panel.boundingBox())!

  async function dragHandle(name: string, dx: number, dy: number) {
    const handle = (await panel.getByRole('button', { name, exact: true }).boundingBox())!
    const x = handle.x + handle.width / 2
    const y = handle.y + handle.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 5 })
    await page.mouse.up()
    return (await panel.boundingBox())!
  }

  const bottom = await dragHandle('从底部调整 AI 助手高度', 24, -96)
  expect(bottom).toEqual({ ...initial, height: initial.height - 96 })
  const top = await dragHandle('从顶部调整 AI 助手高度', 0, 40)
  expect(top).toEqual({ ...bottom, y: bottom.y + 40, height: bottom.height - 40 })

  const topLeft = await dragHandle('从左上角调整 AI 助手大小', -64, -40)
  expect(topLeft).toEqual({ ...bottom, x: bottom.x - 64, width: bottom.width + 64 })
  const bottomRight = await dragHandle('从右下角调整 AI 助手大小', -48, 48)
  expect(bottomRight).toEqual({
    ...topLeft,
    width: topLeft.width - 48,
    height: topLeft.height + 48,
  })

  const topRight = await dragHandle('从右上角调整 AI 助手大小', 24, -16)
  expect(topRight).toEqual({
    ...bottomRight,
    y: bottomRight.y - 16,
    width: bottomRight.width + 24,
    height: bottomRight.height + 16,
  })
  const bottomLeft = await dragHandle('从左下角调整 AI 助手大小', 24, -16)
  expect(bottomLeft).toEqual({
    ...topRight,
    x: topRight.x + 24,
    width: topRight.width - 24,
    height: topRight.height - 16,
  })

  await panel.getByRole('button', { name: '从底部调整 AI 助手高度' }).press('ArrowDown')
  const resizedHeight = `${bottomLeft.height + 16}px`
  await expect(panel).toHaveCSS('height', resizedHeight)
  await panel.getByRole('button', { name: '固定到右侧', exact: true }).click()
  await expect(panel).toHaveCSS('height', '960px')
  await panel.getByRole('button', { name: '取消固定，切换为悬浮面板' }).click()
  await expect(panel).toHaveCSS('height', resizedHeight)
  await page.setViewportSize({ width: 1200, height: 520 })
  await expect(panel).toHaveCSS('height', '488px')
  const bounded = (await panel.boundingBox())!
  expect(bounded.y).toBe(16)
  expect(bounded.y + bounded.height).toBe(504)
})

test('布局切换及 Activity 多标签切换不中断正在生成的回复', async ({ page }) => {
  mock.hold = new Promise<void>((resolve) => {
    mock.release = resolve
  })
  await installAiApi(page, ['ai:use'])
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/system/users')
  await page.getByRole('link', { name: '系统参数' }).click()
  await askFromCommands(page, '保持流式输出')
  await expect(drawer(page).getByText('正在生成回复')).toBeVisible()
  await expect(
    drawer(page).locator('[data-align="block-end"]').getByRole('button', { name: '停止生成' }),
  ).toBeVisible()
  if (crossOrigin) {
    await expect(drawer(page).getByText('正在返回数据。')).toBeVisible()
  }
  const element = await drawer(page).elementHandle()
  const input = await prompt(page).elementHandle()
  await drawer(page).getByRole('button', { name: '取消固定，切换为悬浮面板' }).click()
  await expect(drawer(page)).toHaveAttribute('data-ai-mode', 'floating')
  const tabs = page.getByRole('tablist', { name: '已打开页面标签' })
  await tabs.getByRole('tab', { name: '用户管理' }).click()
  await expect(page).toHaveURL(/\/system\/users$/)
  await page.keyboard.press('Control+,')
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '布局与密度' }).click()
  const layouts = [
    ['双列菜单', 'sidebar-mixed-nav'],
    ['水平布局', 'header-nav'],
    ['侧边导航', 'header-sidebar-nav'],
    ['混合垂直', 'mixed-nav'],
    ['混合双列', 'header-mixed-nav'],
    ['垂直布局', 'sidebar-nav'],
  ]
  // 同一页面必须逐个切换布局，验证原抽屉节点始终存在。
  /* oxlint-disable eslint/no-await-in-loop */
  for (const [label, mode] of layouts) {
    await settings.getByRole('radio', { name: label, exact: true }).click()
    await expect(page.locator('[data-slot="admin-shell"]')).toHaveAttribute(
      'data-layout-mode',
      mode!,
    )
    expect(await element.evaluate((node) => node.isConnected)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      1366,
    )
  }
  /* oxlint-enable eslint/no-await-in-loop */
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await tabs.getByRole('tab', { name: '系统参数' }).click()
  await expect(page).toHaveURL(/\/system\/params$/)
  expect(await input.evaluate((node) => node.isConnected)).toBe(true)
  if (crossOrigin) {
    const previousHistoryQueries = mock.entered.filter((entry) => entry === 'listMessages:').length
    await closeAssistant(page)
    await openAssistant(page, false)
    await expect
      .poll(() => mock.entered.filter((entry) => entry === 'listMessages:').length)
      .toBeGreaterThan(previousHistoryQueries)
    await expect(drawer(page).getByText('正在返回数据。')).toBeVisible()
  }
  mock.release?.()
  await expect(drawer(page).getByText(/已回答 保持流式输出/)).toBeVisible()
  expect(mock.calls).toHaveLength(1)
})

test('确认审批先更新成功卡与用户表，续写失败后保留终态，刷新依然可见', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  await page.goto('/system/users')
  await expect(page.getByRole('row', { name: /研发成员/ })).toBeVisible()
  const initialQueries = mock.userQueries
  // 先看流里的写卡，避免历史接口返回的同一张卡掩盖流格式错误。
  const history = Promise.withResolvers<void>()
  mock.historyHold = history.promise
  mock.release = history.resolve
  await askFromCommands(page, '提议禁用用户')
  const card = drawer(page).getByRole('region', { name: '启用或停用用户' })
  const confirm = card.getByRole('button', { name: '确认执行' })
  await expect(card.getByText('将浏览器成员设为禁用')).toBeVisible()
  await expect(confirm).toBeDisabled()
  history.resolve()
  await expect(confirm).toBeEnabled()
  await card.getByRole('button', { name: '冻结参数' }).click()
  await expect(card.getByText(MEMBER_PROFILE.user.id, { exact: false })).toBeVisible()
  if (crossOrigin) {
    mock.hold = new Promise<void>((resolve) => {
      mock.release = resolve
    })
  }
  await confirm.click()
  await expect(card.getByText('执行成功')).toBeVisible()
  await expect.poll(() => mock.userQueries).toBeGreaterThan(initialQueries)
  await expect(page.getByRole('row', { name: /研发成员/ })).toContainText('停用')
  if (crossOrigin) {
    await expect(drawer(page).getByText('审批已提交，模型续写失败')).toHaveCount(0)
    mock.release?.()
  }
  await expect(drawer(page).getByText('审批已提交，模型续写失败')).toBeVisible()
  await expect(card.getByText('执行成功')).toBeVisible()
  await expect(confirm).toHaveCount(0)
  expect(mock.decisions).toEqual([
    { trigger: 'approve-tool', conversationId: ids.first, executionId, modelId: 'stub-fast' },
  ])
  await page.reload()
  await openAssistant(page)
  await expect(card.getByText('执行成功')).toBeVisible()
  await expect(card.getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0)
})

test('双击写卡确认只提交一次，响应丢失后以历史里的拒绝终态为准', async ({ page }) => {
  mock.conversations = [detail(ids.first)]
  const pending = pendingCard()
  mock.card = pending
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  const gate = Promise.withResolvers<void>()
  mock.release = gate.resolve
  await page.route('**/api/ai/chat', async (route) => {
    mock.decisions.push(route.request().postDataJSON())
    await gate.promise
    // 另一端的拒绝先提交，本端没收到冲突响应。
    mock.card = decidedCard(pending, 'reject-tool')
    await route.abort('connectionreset')
  })
  await page.goto('/dashboard')
  await openAssistant(page)
  const card = drawer(page).getByRole('region', { name: '启用或停用用户' })
  const confirm = card.getByRole('button', { name: '确认执行' })
  const reject = card.getByRole('button', { name: '拒绝', exact: true })
  await confirm.dblclick()
  await expect(card.getByRole('button', { name: '正在提交…' })).toBeDisabled()
  await expect(reject).toBeDisabled()
  gate.resolve()
  await expect(card.getByText('已拒绝')).toBeVisible()
  await expect(card.getByText('已取消')).toBeVisible()
  await expect(card.getByText('执行成功')).toHaveCount(0)
  await expect(confirm).toHaveCount(0)
  await expect(reject).toHaveCount(0)
  await page.reload()
  await openAssistant(page)
  await expect(card.getByText('已拒绝')).toBeVisible()
  expect(mock.decisions).toEqual([
    { trigger: 'approve-tool', conversationId: ids.first, executionId, modelId: 'stub-fast' },
  ])
})

test('拒绝审批进入终态，超时审批按钮禁用，撤销写权限后仍可拒绝', async ({ page }) => {
  mock.conversations = [detail(ids.first)]
  mock.card = pendingCard(new Date(Date.now() - 1000).toISOString())
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  await page.goto('/dashboard')
  await openAssistant(page)
  const card = drawer(page).getByRole('region', { name: '启用或停用用户' })
  await expect(card.getByText('已过期')).toBeVisible()
  await expect(card.getByRole('button', { name: '确认执行' })).toBeDisabled()
  await expect(card.getByRole('button', { name: '拒绝', exact: true })).toBeDisabled()
  expect(mock.decisions).toHaveLength(0)

  mock.card = pendingCard()
  await page.route('**/api/rpc/admin/auth/me', async (route) => {
    await route.fulfill({
      headers: cors,
      json: { json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'ai:use'] } },
    })
  })
  await page.reload()
  await openAssistant(page)
  await expect(card.getByText('当前权限不足，无法确认执行。')).toBeVisible()
  await card.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect(card.getByText('已拒绝')).toBeVisible()
  await expect(card.getByText('已取消')).toBeVisible()
  await expect(card.getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0)
  expect(mock.decisions).toEqual([
    { trigger: 'reject-tool', conversationId: ids.first, executionId, modelId: 'stub-fast' },
  ])
})

test('重开抽屉从持久化数据发现其他客户端已提交的操作并刷新主表', async ({ page }) => {
  mock.conversations = [detail(ids.first)]
  mock.card = pendingCard()
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  await page.goto('/system/users')
  await openAssistant(page)
  const card = drawer(page).getByRole('region', { name: '启用或停用用户' })
  await expect(card.getByRole('button', { name: '确认执行' })).toBeEnabled()
  await closeAssistant(page)
  const previousQueries = mock.userQueries
  mock.card = decidedCard(mock.card, 'approve-tool')
  await openAssistant(page)
  await expect(card.getByText('执行成功')).toBeVisible()
  await expect.poll(() => mock.userQueries).toBe(previousQueries + 1)
  expect(mock.approvalLookups).toEqual([])
  expect(mock.decisions).toHaveLength(0)
})

test('35 条消息重新核验时隐藏两页旧缓存与冻结参数，详情 404 不显示旧内容', async ({ page }) => {
  mock.conversations = [detail(ids.first)]
  mock.card = pendingCard()
  mock.approvalOlder = true
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  await page.goto('/dashboard')
  await openAssistant(page)
  const panel = drawer(page)
  const card = panel.getByRole('region', { name: '启用或停用用户' })
  const oldContent = panel.getByText(/历史消息 35|历史消息 5\s|缓存工具姓名|将浏览器成员设为禁用/)
  await expect(panel.getByRole('cell', { name: '缓存工具姓名' })).toBeVisible()
  await panel.locator('[data-slot="ai-conversation-scroll"]').evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(panel.getByText(/历史消息 5\s/)).toBeAttached()
  await card.getByRole('button', { name: '冻结参数' }).click()
  await expect(card.getByText(MEMBER_PROFILE.user.id, { exact: false })).toBeVisible()
  await closeAssistant(page)

  const detailWait = Promise.withResolvers<void>()
  const historyWait = Promise.withResolvers<void>()
  mock.detailHold = detailWait.promise
  mock.historyHold = historyWait.promise
  mock.card = undefined
  mock.redactHistory = true
  try {
    await openAssistant(page, false)
    await expect(prompt(page)).toBeDisabled()
    await expect(oldContent).toHaveCount(0)
    const previousHistoryQueries = mock.entered.filter((entry) => entry === 'listMessages:').length
    detailWait.resolve()
    await expect
      .poll(() => mock.entered.filter((entry) => entry === 'listMessages:').length)
      .toBeGreaterThan(previousHistoryQueries)
    await expect(oldContent).toHaveCount(0)
    await expect(card.getByText(MEMBER_PROFILE.user.id, { exact: false })).toHaveCount(0)
  } finally {
    detailWait.resolve()
    historyWait.resolve()
  }
  await expect(prompt(page)).toBeEnabled()
  await expect(panel.getByText('历史业务数据已隐藏').first()).toBeVisible()
  await expect(oldContent).toHaveCount(0)

  // 先恢复一份有正文的已授权快照，再验证 404 不会回退到该快照。
  await closeAssistant(page)
  mock.redactHistory = false
  await openAssistant(page)
  await expect(panel.getByText(/历史消息 35/)).toBeAttached()
  await closeAssistant(page)
  mock.detailDenied = true
  await openAssistant(page, false)
  await expect(panel.getByRole('button', { name: '加载失败，请重试' })).toBeVisible()
  await expect(oldContent).toHaveCount(0)
  await expect(prompt(page)).toBeDisabled()
})

test('第 31 条之前的已知审批单在其他客户端执行后，仅补查该执行单并刷新一次业务表', async ({
  page,
}) => {
  mock.conversations = [detail(ids.first)]
  mock.card = pendingCard()
  mock.approvalOlder = true
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write'])
  await page.goto('/system/users')
  await expect(page.getByRole('row', { name: /研发成员/ })).toContainText('正常使用')
  await openAssistant(page)
  const panel = drawer(page)
  const card = panel.getByRole('region', { name: '启用或停用用户' })
  await expect(card.getByRole('button', { name: '确认执行' })).toBeEnabled()
  const before = mock.userQueries
  await closeAssistant(page)
  mock.card = decidedCard(mock.card, 'approve-tool')
  await openAssistant(page)
  await expect(page.getByRole('row', { name: /研发成员/ })).toContainText('停用')
  expect(mock.approvalLookups).toEqual([[executionId]])
  expect(mock.entered).not.toContain('listMessages:older-than-6')
  await closeAssistant(page)
  await openAssistant(page)
  expect(mock.userQueries).toBe(before + 1)
})

test('跨标签只读取点名页面的字段，关闭标签后返回不可用', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:write'])
  await page.goto('/system/users')
  const keyword = page.getByRole('textbox', { name: /搜索姓名/ })
  await keyword.fill('用户筛选')
  const status = page.getByRole('combobox', { name: '全部状态' })
  await status.click()
  await page.getByRole('option', { name: /^(正常使用|启用)$/ }).click()
  await page.getByRole('checkbox', { name: '选择用户 研发成员' }).check()
  await openAssistant(page)
  const panel = drawer(page)
  await expect(panel.getByRole('button', { name: '附加当前页面' })).toHaveCount(0)

  await page.getByRole('link', { name: '系统参数' }).click()
  await page.getByRole('textbox', { name: /搜索参数键或名称/ }).fill('参数筛选')
  await send(page, '你好')
  await expect(panel.getByText(/已回答 你好/)).toBeVisible()
  expect(mock.pageReadResponses).toHaveLength(0)

  const users = { status: 'available', pathname: '/system/users', title: '用户管理' } as const
  await askForPage(
    page,
    '用户管理用了哪些筛选条件？',
    { pathname: '/system/users', field: 'filters' },
    {
      ...users,
      activeFilters: { keyword: '用户筛选', status: 'active' },
    },
  )
  await askForPage(
    page,
    '用户管理选中了哪些项？',
    { pathname: '/system/users', field: 'selection' },
    {
      ...users,
      selectedIds: [MEMBER_PROFILE.user.id],
      selectedCount: 1,
    },
  )
  const paramsPage = (url: URL) =>
    url.pathname === '/system/params' && url.searchParams.get('keyword') === '参数筛选'
  await expect(page).toHaveURL(paramsPage)
  await page.getByRole('button', { name: '关闭用户管理标签' }).click()
  await askForPage(
    page,
    '用户管理的筛选还在吗？',
    { pathname: '/system/users', field: 'filters' },
    {
      status: 'unavailable',
    },
  )
  await expect(page).toHaveURL(paramsPage)
})

async function selectMatchingUsers(page: Page, total = 80) {
  const members = Array.from({ length: total }, (_, index) => ({
    ...MEMBER_PROFILE.user,
    id: crypto.randomUUID(),
    name: '成员' + index,
    isSuperAdmin: false,
    roleIds: [],
    departmentIds: [],
    memberships: [],
    roleBindings: [],
    roleCodes: MEMBER_PROFILE.roles,
    updatedAt: timestamp,
  }))
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    const { page, pageSize } = route.request().postDataJSON().json
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          items: members.slice((page - 1) * pageSize, page * pageSize),
          pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
        },
      },
    })
  })
  await page.goto('/system/users')
  await page.getByRole('checkbox', { name: '全选当前页可操作用户' }).check()
  if (total <= 100) {
    await page.getByRole('button', { name: '选择全部匹配用户' }).click()
    await expect(page.getByText('已选 ' + total + ' 个用户', { exact: true })).toBeVisible()
  }
  return members
}

test('用户管理跨页选中 80 项时仅回传 20 个 ID 和实际总量', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:write'])
  const members = await selectMatchingUsers(page)
  await openAssistant(page)
  await askForPage(
    page,
    '选中了哪些用户？',
    { field: 'selection' },
    {
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
      selectedIds: members.slice(0, 20).map(({ id }) => id),
      selectedCount: 80,
    },
  )
})

test('匹配超百人时提示缩小范围，不能全选', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:write'])
  await selectMatchingUsers(page, 101)
  await expect(page.getByText('一次最多选择 100 人，请缩小筛选范围')).toBeVisible()
  await expect(page.getByRole('button', { name: '选择全部匹配用户' })).toHaveCount(0)
})

test('勾选为空或单个时引导人工，改回原集合也不接受迟到的预览', async ({ page }) => {
  test.setTimeout(60000)
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write', 'approval:read', 'approval:start'])
  const syncs: { selectionVersion: number; ids: string[] }[] = []
  const wait = Promise.withResolvers<void>()
  mock.release = wait.resolve
  let previews = 0
  await page.route('**/api/rpc/admin/ai/syncDisableSelection', (route) => {
    const input = route.request().postDataJSON().json
    syncs.push(input)
    return route.fulfill({
      headers: cors,
      json: { json: { selectionVersion: input.selectionVersion } },
    })
  })
  await page.route('**/api/rpc/admin/ai/previewDisableSelection', async (route) => {
    previews++
    const input = route.request().postDataJSON().json
    await wait.promise
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          digest: 'a'.repeat(64),
          expiresAt: '2099-12-18T01:00:00Z',
          targets: input.ids.map((id: string) => ({
            id,
            username: '示例',
            updatedAt: timestamp,
            departmentId: null,
            authorityVersion: 'v1',
          })),
        },
      },
    })
  })
  await selectMatchingUsers(page)
  await page.getByRole('button', { name: '清除选择' }).click()
  const request = async () => {
    await openAssistant(page)
    await send(page, '请停用我勾选的账号')
  }
  await request()
  await expect(page.getByText('请先勾选要停用的账号。')).toBeVisible()
  await page.getByRole('checkbox', { name: '选择用户 成员0', exact: true }).check()
  await request()
  await expect(page.getByText(/只选择了一个账号/)).toBeVisible()
  expect(previews).toBe(0)
  const second = page.getByRole('checkbox', { name: '选择用户 成员1', exact: true })
  await second.check()
  await request()
  await expect.poll(() => previews).toBe(1)
  await second.uncheck()
  await second.check()
  await expect.poll(() => syncs.length).toBeGreaterThan(3)
  const reply = page.waitForResponse('**/api/rpc/admin/ai/previewDisableSelection')
  wait.resolve()
  await reply
  await expect(page.getByText('已选 2 个用户', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog', { name: /预览停用/ })).toBeHidden()
  expect(syncs[3]!.selectionVersion).toBeGreaterThan(syncs[2]!.selectionVersion)
})

test('预览完整勾选，断网改选后先同步，重新预览提交失联只查回执', async ({ page }) => {
  test.setTimeout(60000)
  await installAiApi(page, ['ai:use', 'ai:mutate', 'user:write', 'approval:read', 'approval:start'])
  const syncs: { selectionVersion: number; ids: string[] }[] = []
  const previews: { selectionVersion: number; ids: string[]; runId: string }[] = []
  const submissions: unknown[] = []
  const receipts: unknown[] = []
  const digest = 'a'.repeat(64)
  const reviewerId = crypto.randomUUID()
  const expiresAt = '2099-12-18T01:00:00Z'
  const targets = (list: string[]) =>
    list.map((id, i) => ({
      id,
      username: '账号' + i,
      updatedAt: timestamp,
      departmentId: null,
      authorityVersion: 'v1',
    }))
  await page.route('**/api/rpc/admin/ai/syncDisableSelection', (route) => {
    const input = route.request().postDataJSON().json
    syncs.push(input)
    return route.fulfill({
      headers: cors,
      json: { json: { selectionVersion: input.selectionVersion } },
    })
  })
  await page.route('**/api/rpc/admin/ai/previewDisableSelection', (route) => {
    const input = route.request().postDataJSON().json
    previews.push(input)
    return route.fulfill({
      headers: cors,
      json: { json: { digest, expiresAt, targets: targets(input.ids) } },
    })
  })
  await page.route('**/api/rpc/admin/ai/submitDisableSelection', (route) => {
    submissions.push(route.request().postDataJSON().json)
    return route.abort('connectionreset')
  })
  await page.route('**/api/rpc/admin/ai/disableSelectionResult', (route) => {
    receipts.push(route.request().postDataJSON().json)
    return route.fulfill({ headers: cors, json: { json: { id: ids.fresh } } })
  })
  await page.route('**/api/rpc/admin/proposals/get', (route) =>
    route.fulfill({
      headers: cors,
      json: {
        json: {
          id: ids.fresh,
          actorId: ADMIN_PROFILE.user.id,
          source: 'embedded',
          reviewerId,
          expiresAt,
          state: 'review',
          diff: { kind: 'disable', targets: targets(previews[1]!.ids) },
        },
      },
    }),
  )
  const members = await selectMatchingUsers(page)
  const select = (i: number) =>
    page.getByRole('checkbox', { name: '选择用户 成员' + i, exact: true })
  await select(0).uncheck()
  await select(1).uncheck()
  await select(2).uncheck()
  expect(syncs).toHaveLength(0)
  const promptText = '请停用我勾选的账号'
  await openAssistant(page)
  await send(page, promptText)
  const dialog = page.getByRole('dialog', { name: '预览停用 77 个账号' })
  await expect(dialog.getByRole('listitem')).toHaveCount(77)
  expect(previews[0]?.ids).toEqual(members.slice(3).map(({ id }) => id))
  expect(JSON.stringify(mock.calls)).not.toContain(members[3]!.id)
  expect(mock.pageReadResponses).toHaveLength(0)
  const field = dialog.getByLabel('审批人用户 ID')
  const submit = dialog.getByRole('button', { name: '确认名单并提交复核' })
  await field.fill(ADMIN_PROFILE.user.id)
  await expect(submit).toBeDisabled()
  await field.fill(members[3]!.id)
  await expect(submit).toBeDisabled()
  await field.fill(reviewerId)
  await expect(submit).toBeEnabled()
  await page.context().setOffline(true)
  await expect(dialog).toBeHidden()
  await select(0).check()
  await select(3).uncheck()
  await expect(page.getByText('已选 77 个用户', { exact: true })).toBeVisible()
  await expect(page.getByText(/已离线，改选/)).toBeVisible()
  expect(syncs).toHaveLength(1)
  await page.context().setOffline(false)
  await expect.poll(() => syncs.length).toBe(2)
  expect(syncs[1]!.selectionVersion).toBeGreaterThan(syncs[0]!.selectionVersion)
  expect(syncs[1]!.ids).toContain(members[0]!.id)
  expect(syncs[1]!.ids).not.toContain(members[3]!.id)
  expect(previews).toHaveLength(1)
  expect(submissions).toHaveLength(0)
  await openAssistant(page)
  await send(page, promptText)
  await expect(dialog).toBeVisible()
  expect(previews[1]?.ids).toEqual(syncs[1]!.ids)
  expect(previews[1]?.runId).not.toBe(previews[0]?.runId)
  await field.fill(reviewerId)
  await submit.click()
  await expect(page.getByRole('dialog', { name: '受控操作' })).toContainText('等待独立审批')
  expect(submissions).toEqual([{ ...previews[1], digest, reviewerId }])
  expect(receipts).toEqual([{ ...mock.calls[1]!.body.disableView, runId: previews[1]!.runId }])
  await page.reload()
  await expect(page.getByRole('checkbox', { name: '全选当前页可操作用户' })).not.toBeChecked()
  expect(submissions).toHaveLength(1)
  expect(receipts).toHaveLength(1)
})

test('助手筛选后跨页勾选全部稳定 ID，换页可取消，改筛选后清空', async ({ page }) => {
  await installAiApi(page, ['ai:use', 'user:write'])
  const departmentId = MEMBER_PROFILE.department.id
  const members = Array.from({ length: 80 }, (_, i) => ({
    ...MEMBER_PROFILE.user,
    id: crypto.randomUUID(),
    name: '样本' + i,
    status: 'disabled',
    departmentId,
    isSuperAdmin: false,
    roleIds: [],
    departmentIds: [],
    memberships: [],
    roleBindings: [],
    roleCodes: [],
    updatedAt: timestamp,
  }))
  mock.selectionIds = members.map((row) => row.id).toReversed()
  const verified: string[][] = []
  await page.route('**/api/rpc/admin/ai/verifyUserSelection', async (route) => {
    const input = route.request().postDataJSON().json
    expect(input).toMatchObject({ departmentId, status: 'disabled' })
    verified.push(input.ids)
    await route.fulfill({ headers: cors, json: { json: { count: 80 } } })
  })
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    const input = route.request().postDataJSON().json
    const { page, pageSize } = input
    const filtered =
      input.status === 'disabled' && input.departmentId === departmentId && !input.keyword
    await route.fulfill({
      headers: cors,
      json: {
        json: {
          items: filtered ? members.slice((page - 1) * pageSize, page * pageSize) : [],
          pagination: { page, pageSize, total: filtered ? 80 : 0, totalPages: filtered ? 4 : 0 },
        },
      },
    })
  })
  await page.goto('/system/users')
  await openAssistant(page)
  await send(page, '筛选并选中研发中心全部停用账号')
  await expect(page.getByText('已选 80 个用户', { exact: true })).toBeVisible()
  await expect.poll(() => verified).toEqual([mock.selectionIds])
  await openAssistant(page)
  await askForPage(
    page,
    '核对选中的用户',
    { field: 'selection' },
    {
      status: 'available',
      pathname: '/system/users',
      title: '用户管理',
      selectedIds: mock.selectionIds.slice(0, 20),
      selectedCount: 80,
    },
  )
  await closeAssistant(page)
  await page.getByRole('button', { name: '下一页' }).click()
  const member = page.getByRole('checkbox', { name: '选择用户 样本20', exact: true })
  await expect(member).toBeChecked()
  await member.uncheck()
  await expect(page.getByText('已选 79 个用户', { exact: true })).toBeVisible()
  await page.locator('[data-slot="table-search"] input').first().fill('other')
  await expect(page.getByText('已选 79 个用户', { exact: true })).toBeHidden()
  expect(verified).toHaveLength(1)
})

test('用户页切走再返回，迟到的全选不更改筛选和选择', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.hold = gate.promise
  mock.release = gate.resolve
  mock.selectionIds = [MEMBER_PROFILE.user.id]
  await installAiApi(page, ['ai:use', 'user:write'])
  await page.goto('/system/users')
  await openAssistant(page)
  await send(page, '筛选并选中研发中心全部停用账号')
  await expect.poll(() => mock.calls[0]?.body.selectionView).toBeDefined()
  const commands = await openCommands(page)
  await commands.getByRole('option', { name: '系统参数', exact: true }).click()
  await expect(page).toHaveURL(/\/system\/params$/)
  await page.goBack()
  await expect(page.getByRole('checkbox', { name: '全选当前页可操作用户' })).toBeVisible()
  gate.resolve()
  await expect(drawer(page).getByText(/已回答 筛选并选中/)).toBeVisible()
  await expect(page).toHaveURL(/\/system\/users$/)
  expect(mock.entered.some((path) => path.startsWith('verifyUserSelection:'))).toBe(false)
})

async function installParamChat(page: Page, hold?: Promise<void>, readonly = false) {
  const site = {
    id: ids.history,
    key: 'sys.site_name',
    value: '保密原值',
    name: '平台名称',
    valueType: 'string',
    isPublic: false,
    isReadonly: readonly,
    updatedAt: timestamp,
  }
  const updatedAt = '2026-11-25T00:00:01Z'
  const writes: unknown[] = []
  const receipts: unknown[] = []
  mock.formFields = { id: site.id, key: site.key, updatedAt: timestamp, value: '待确认标题' }
  await installAiApi(page, ['ai:use'])
  await page.route('**/api/rpc/admin/params/getByKey', async (route) => {
    expect(route.request().postDataJSON().json).toEqual({ key: site.key })
    await hold
    await route.fulfill({ headers: cors, json: { json: site } })
  })
  await page.route('**/api/rpc/admin/params/update', (route) => {
    const input = route.request().postDataJSON().json
    writes.push(input)
    return route.fulfill({
      headers: cors,
      json: { json: { ...site, value: input.value, ...mock.persistedForm, updatedAt } },
    })
  })
  await page.route('**/api/rpc/admin/ai/finishFormRun', (route) => {
    const input = route.request().postDataJSON().json
    expect(input).toMatchObject({
      ...mock.calls.at(-1)!.body.formView,
      pathname: '/system/params',
    })
    expect(JSON.stringify(input)).not.toContain(site.value)
    receipts.push(input.receipt)
    const result =
      input.receipt.type === 'saved'
        ? verifySavedFields(input.receipt.values)
        : input.receipt.type === 'resume'
          ? 'waiting'
          : input.receipt.type
    return route.fulfill({ headers: cors, json: { json: { result } } })
  })
  await page.goto('/system/params')
  await expect(page.getByRole('button', { name: '新建参数' })).toBeVisible()
  await openAssistant(page)
  await send(page, '先把平台名称填成待确认标题给我看')
  return {
    editor: page.getByRole('dialog', { name: '编辑系统参数' }),
    site,
    updatedAt,
    writes,
    receipts,
  }
}

function verifySavedFields(values: Record<string, string>) {
  return Object.entries(mock.persistedForm ?? {}).every(([key, value]) => values[key] === value)
    ? 'verified'
    : 'unverified'
}

test('参数预填由用户改值后保存一次，以原修订提交，回执只带保存结果', async ({ page }) => {
  const { editor, site, updatedAt, writes, receipts } = await installParamChat(page)
  const value = editor.getByPlaceholder('例如 false')
  await expect(value).toHaveValue('待确认标题')
  await value.fill('人工确定标题')
  expect(writes).toEqual([])
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByText('已核实本次表单保存结果。')).toBeVisible()
  expect(writes).toMatchObject([
    { id: site.id, expectedUpdatedAt: timestamp, value: '人工确定标题' },
  ])
  expect(receipts).toEqual([
    { type: 'saved', id: site.id, updatedAt, values: { value: '人工确定标题' } },
  ])
  expect(JSON.stringify(mock.calls)).not.toContain(site.value)
})

test('参数保存回包与提交值不一致时按人工原值核验，保留空格', async ({ page }) => {
  mock.persistedForm = { value: '不同的回包值' }
  const { editor, site, updatedAt, writes, receipts } = await installParamChat(page)
  const value = '  人工确定标题  '
  await editor.getByPlaceholder('例如 false').fill(value)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByText('暂未核实本次保存结果，请在列表中核对。')).toBeVisible()
  expect(writes).toMatchObject([{ id: site.id, value }])
  expect(receipts).toEqual([{ type: 'saved', id: site.id, updatedAt, values: { value } }])
})

test('参数预填异步加载期间用户打开新建表单，保留人工输入', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.release = gate.resolve
  const loading = page.waitForRequest('**/api/rpc/admin/params/getByKey')
  const { editor, writes, receipts } = await installParamChat(page, gate.promise)
  await loading
  await page.getByRole('button', { name: '新建参数' }).click()
  const input = page.getByPlaceholder('例如 sys.maintenance_mode')
  await input.fill('sys.manual')
  gate.resolve()
  await expect.poll(() => receipts).toEqual([{ type: 'blocked' }])
  await expect(input).toHaveValue('sys.manual')
  await expect(editor).toHaveCount(0)
  expect(writes).toEqual([])
})

test('参数预填拒绝只读记录', async ({ page }) => {
  const { editor, writes, receipts } = await installParamChat(page, undefined, true)
  await expect.poll(() => receipts).toEqual([{ type: 'blocked' }])
  await expect(editor).toHaveCount(0)
  expect(writes).toEqual([])
})

test('参数预填取消不保存，刷新只查后续任务的状态', async ({ page }) => {
  const { editor, writes, receipts } = await installParamChat(page)
  await editor.getByRole('button', { name: '取消' }).click()
  await expect.poll(() => receipts).toEqual([{ type: 'cancelled' }])
  await openAssistant(page)
  await send(page, '再次预填平台名称')
  await expect(editor).toBeVisible()
  expect(mock.calls[1]!.body.formView!.draftRevision).toBeGreaterThan(
    mock.calls[0]!.body.formView!.draftRevision,
  )
  await page.reload()
  await expect.poll(() => receipts).toEqual([{ type: 'cancelled' }, { type: 'resume' }])
  await expect(editor).toHaveCount(0)
  expect(writes).toEqual([])
})

async function installDictChat(page: Page) {
  const receipts: string[] = []
  await installAiApi(page, ['ai:use'])
  await page.route('**/api/rpc/admin/ai/continueRun', async (route) => {
    const { receipt, ...cursor } = ContinueAiRunInputSchema.parse(
      route.request().postDataJSON()?.json,
    )
    expect(mock.dictRun).toMatchObject(cursor)
    receipts.push(receipt.type)
    mock.dictRun = AiRunSchema.parse({
      ...mock.dictRun,
      version: cursor.version + 1,
      callId: crypto.randomUUID(),
      action:
        receipt.type === 'resume'
          ? { type: 'done', result: 'notFound', code: 'order_status' }
          : receipt.type === 'drafted'
            ? { type: 'awaitSave', code: 'order_status' }
            : receipt.type === 'saved'
              ? { type: 'done', result: 'verified', code: 'order_status' }
              : { type: 'done', result: receipt.type },
    })
    await route.fulfill({ headers: cors, json: { json: mock.dictRun } })
  })
  await page.goto('/system/dicts')
  await expect(page.getByRole('button', { name: '字典助手' })).toBeVisible()
  await openAssistant(page)
  return receipts
}

test('聊天预填允许接管，只在人工保存一次后回报核实结果', async ({ page }) => {
  const receipts = await installDictChat(page)
  const saves: unknown[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/dicts/create')) {
      saves.push(request.postDataJSON().json)
    }
  })
  await send(page, '核对订单状态并预填')
  await expect.poll(() => receipts).toEqual(['drafted'])
  const editor = page.getByRole('dialog', { name: '新建数据字典' })
  await editor.getByLabel('字典名称').fill('接管后的订单状态')
  expect(saves).toHaveLength(0)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByText('已核实字典 order_status 保存成功。')).toBeVisible()
  expect(saves).toMatchObject([{ code: 'order_status', name: '接管后的订单状态' }])
  expect(receipts).toEqual(['drafted', 'saved'])
  expect(mock.calls).toHaveLength(1)
})

test('聊天预填刷新后只复查一次，不重放草稿或新建任务', async ({ page }) => {
  const receipts = await installDictChat(page)
  await send(page, '核对订单状态并预填')
  await expect.poll(() => receipts).toEqual(['drafted'])
  await page.reload()
  await expect.poll(() => receipts).toEqual(['drafted', 'resume'])
  await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
  expect(mock.calls).toHaveLength(1)
  expect(mock.entered.some((path) => path.startsWith('startRun:'))).toBe(false)
})

for (const width of [1440, 375]) {
  test(`字典页聊天复用服务端任务，收起助手且只预填一次（${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 })
    const receipts = await installDictChat(page)
    await send(page, '核对订单状态并预填')
    const editor = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(editor.getByLabel('字典编码')).toHaveValue('order_status')
    await expect(drawer(page)).toBeHidden()
    await editor.getByRole('button', { name: '取消' }).click()
    await expect.poll(() => receipts).toEqual(['drafted', 'cancelled'])
    expect(mock.calls).toHaveLength(1)
    expect(mock.entered.some((path) => path.startsWith('startRun:'))).toBe(false)
    await openAssistant(page)
    await expect(drawer(page).getByText('正在返回数据。已回答 核对订单状态并预填')).toBeVisible()
  })
}

test('聊天等待期间用户已输入下一条草稿，不强行切换至预填表单', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.hold = gate.promise
  mock.release = gate.resolve
  const receipts = await installDictChat(page)
  await send(page, '核对订单状态并预填')
  await expect.poll(() => Boolean(mock.dictRun)).toBe(true)
  await prompt(page).fill('我的新问题')
  gate.resolve()
  await expect.poll(() => receipts).toEqual(['blocked'])
  await expect(prompt(page)).toHaveValue('我的新问题')
  await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
})

test('聊天等待期间切走再切回字典页，原请求无权操作新视图', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.hold = gate.promise
  mock.release = gate.resolve
  const receipts = await installDictChat(page)
  await send(page, '核对订单状态并预填')
  await expect.poll(() => Boolean(mock.dictRun)).toBe(true)
  const commands = await openCommands(page)
  await commands.getByRole('option', { name: '系统参数', exact: true }).click()
  await expect(page).toHaveURL(/\/system\/params$/)
  await page.goBack()
  await expect(page.getByRole('button', { name: '字典助手' })).toBeVisible()
  gate.resolve()
  await expect.poll(() => receipts).toEqual(['blocked'])
  await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)
})

async function installNoticeChat(page: Page, holdSave?: Promise<void>) {
  mock.formFields = { title: '维护安排', content: '## 维护时间\n\n本周六' }
  const receipts: unknown[] = []
  const saves: unknown[] = []
  const id = crypto.randomUUID()
  await installAiApi(page, ['ai:use', 'notice:read', 'notice:write'])
  await page.route('**/api/rpc/admin/notices/list', (route) =>
    route.fulfill({
      headers: cors,
      json: { json: { items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } } },
    }),
  )
  await page.route('**/api/rpc/admin/notices/create', async (route) => {
    const input = route.request().postDataJSON().json
    saves.push(input)
    await holdSave
    await route.fulfill({
      headers: cors,
      json: {
        json: { ...input, ...mock.persistedForm, id, status: 'draft', updatedAt: timestamp },
      },
    })
  })
  await page.route('**/api/rpc/admin/ai/finishFormRun', (route) => {
    const { pathname, receipt } = route.request().postDataJSON().json
    expect(pathname).toBe('/system/notices')
    receipts.push(receipt)
    const result =
      receipt.type === 'saved'
        ? verifySavedFields(receipt.values)
        : receipt.type === 'resume'
          ? 'waiting'
          : receipt.type
    return route.fulfill({ headers: cors, json: { json: { result } } })
  })
  await page.goto('/system/notices')
  const create = page.getByRole('button', { name: '新建公告', exact: true })
  await expect(create).toBeVisible({ timeout: 30_000 })
  await openAssistant(page)
  await send(page, mock.hold ? '保持流式输出' : '公告先填好给我看')
  const dialog = page.getByRole('dialog', { name: '新建公告' })
  return { receipts, saves, id, create, dialog }
}

test('公告预填仅允许人工保存草稿，回执核对修改后的标题和 Markdown 正文', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.release = gate.resolve
  const { receipts, saves, id, dialog } = await installNoticeChat(page, gate.promise)
  const title = dialog.getByRole('textbox', { name: '公告标题' })
  await expect(title).toHaveValue('维护安排')
  await expect(dialog.getByRole('heading', { name: '维护时间' })).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: '创建后立即发布' })).toHaveCount(0)
  await title.fill('维护延期')
  await dialog.getByRole('textbox', { name: '公告正文' }).fill('下周一')
  expect(saves).toHaveLength(0)
  const save = dialog.getByRole('button', { name: '保存草稿' })
  await save.click()
  await expect(save).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  expect(receipts).toEqual([])
  gate.resolve()
  await expect(dialog).toBeHidden()
  const values = { title: '维护延期', content: '## 下周一' }
  expect(saves).toMatchObject([{ ...values, publishNow: false }])
  await expect.poll(() => receipts).toEqual([{ type: 'saved', id, updatedAt: timestamp, values }])
  expect(mock.calls).toHaveLength(1)
})

test('公告保存回包与提交值不一致时按契约核验人工标题和 Markdown 正文', async ({ page }) => {
  mock.persistedForm = { title: '另一标题', content: '另一正文' }
  const { receipts, saves, id, dialog } = await installNoticeChat(page)
  await dialog.getByRole('textbox', { name: '公告标题' }).fill('  维护延期  ')
  await dialog.getByRole('textbox', { name: '公告正文' }).fill('下周一')
  await dialog.getByRole('button', { name: '保存草稿' }).click()
  await expect(page.getByText('暂未核实本次保存结果，请在列表中核对。')).toBeVisible()
  expect(saves).toMatchObject([{ content: '## 下周一', publishNow: false }])
  expect(receipts).toEqual([
    {
      type: 'saved',
      id,
      updatedAt: timestamp,
      values: { title: '维护延期', content: '## 下周一' },
    },
  ])
})

test('公告预填取消不写入，手工新建恢复空表单和发布选项', async ({ page }) => {
  const { receipts, saves, create, dialog } = await installNoticeChat(page)
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect.poll(() => receipts).toEqual([{ type: 'cancelled' }])
  await create.click()
  await expect(dialog.getByRole('textbox', { name: '公告标题' })).toHaveValue('')
  await expect(dialog.getByRole('textbox', { name: '公告正文' })).toHaveText('')
  await expect(dialog.getByRole('checkbox', { name: '创建后立即发布' })).toBeVisible()
  expect(saves).toEqual([])
})

test('公告预填刷新只查任务状态，不恢复草稿或执行保存', async ({ page }) => {
  const { receipts, saves, dialog } = await installNoticeChat(page)
  await expect(dialog.getByRole('textbox', { name: '公告标题' })).toHaveValue('维护安排')
  await page.reload()
  await expect.poll(() => receipts).toEqual([{ type: 'resume' }])
  await expect(dialog).toHaveCount(0)
  expect(saves).toEqual([])
  expect(mock.calls).toHaveLength(1)
})

test('公告预填晚于手工输入时不覆盖用户草稿', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  mock.hold = gate.promise
  mock.release = gate.resolve
  const { saves, create, dialog } = await installNoticeChat(page)
  await expect.poll(() => mock.calls.length).toBe(1)
  await create.click()
  const title = dialog.getByRole('textbox', { name: '公告标题' })
  await title.fill('手工起草')
  gate.resolve()
  await expect(drawer(page).getByText(/已回答 保持流式输出/)).toBeAttached()
  await expect(title).toHaveValue('手工起草')
  await expect(dialog.getByRole('textbox', { name: '公告正文' })).toHaveText('')
  expect(saves).toEqual([])
})
