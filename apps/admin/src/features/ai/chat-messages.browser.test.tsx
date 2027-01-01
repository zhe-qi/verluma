import '@/styles/index.css'

import { MessageText } from '@/components/ai-elements/message'
import type { AiToolTarget } from '@/components/ai-elements/tool-result-cards'
import { AuditExecutionCard, type VisibleAuditExecution } from '@/features/ai-audit/audit-execution'
import { m } from '@/paraglide/messages.js'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type {
  AiActionableToolError,
  AiToolCard,
  AiToolExecutionOutput,
  AiWriteProposal,
} from '@verluma/contract'

import type { ApprovalCard } from './approval'
import {
  getLiveToolCard,
  getTurnDiagnosis,
  withTurnDiagnosis,
  HistoryChatMessage,
  LiveChatMessage,
  type ApprovalControls,
} from './chat-messages'
import type { AiUiMessage } from './chat-transport'

const approval: ApprovalControls = {
  receipts: new Map(),
  submittingId: null,
  disabled: false,
  onDecision: () => {},
}
const openPage = () => {}
const rootCard = {
  visibility: 'current',
  notice: '当前可见结果',
  executionId: '0195b4e2-0000-7000-8000-000000000701',
  toolName: 'queryDepartmentLevel',
  approvalStatus: 'not_required',
  executionStatus: 'succeeded',
  expiresAt: null,
  args: { level: 'root' },
  result: { items: [{ name: '总公司', code: 'HQ', status: 'active' }] },
} satisfies AiToolCard
const emptyChildCard = {
  ...rootCard,
  executionId: '0195b4e2-0000-7000-8000-000000000702',
  args: { level: 'children' },
  result: { items: [] },
} satisfies AiToolCard

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    root.unmount()
    host.remove()
  })
  return (node: ReactNode) => flushSync(() => root.render(node))
}

test('流式文本切换到 Markdown 后保留强调，链接不可点击且图片不加载', async () => {
  const render = mount()
  render(<MessageText markdown streaming text="开始核对" />)
  await expect.element(page.getByText('开始核对')).toBeVisible()
  render(<MessageText markdown streaming text="开始核对 **记录**" />)
  await expect.element(page.getByText('记录', { exact: true })).toBeVisible()
  render(<MessageText markdown text="**结果** [查看](https://example.com) ![示例](/image.png)" />)
  await expect.element(page.getByText('查看', { exact: true })).toBeVisible()
  await expect
    .element(page.getByText('结果', { exact: true }))
    .toHaveAttribute('data-streamdown', 'strong')
  expect(page.getByRole('link').elements()).toHaveLength(0)
  expect(page.getByRole('img').elements()).toHaveLength(0)
})

test.each(['实时', '历史'] as const)('%s消息将多段思考合在一个入口并保留顺序', async (mode) => {
  const render = mount()
  const parts = [
    { type: 'reasoning', text: '核对部门条件。' },
    { type: 'text', text: '我来查询符合条件的用户。' },
    { type: 'reasoning', text: '检查结果范围。' },
    { type: 'text', text: '查询结果如下。' },
  ] as const
  const message = { id: rootCard.executionId, role: 'assistant' as const }
  render(
    mode === '实时' ? (
      <LiveChatMessage
        message={{ ...message, parts: [...parts] }}
        approval={approval}
        openPage={openPage}
      />
    ) : (
      <HistoryChatMessage
        message={{
          ...message,
          sequence: 1,
          createdAt: '2026-12-06T12:00:00Z',
          content: { visibility: 'visible', parts: [...parts] },
          toolCards: [],
        }}
        approval={approval}
        openPage={openPage}
      />
    ),
  )
  const reasoning = page.getByRole('button', { name: m.ai_reasoning() })
  expect(reasoning.elements()).toHaveLength(1)
  await reasoning.click()
  await expect.element(page.getByText(/核对部门条件。\s+检查结果范围。/)).toBeVisible()
  await expect.element(page.getByText('查询结果如下。')).toBeVisible()
})

test.each(['实时', '历史'] as const)('%s消息保留空查询提示和后续一级部门表格', async (mode) => {
  const mountMessage = mount()
  const cards = [emptyChildCard, rootCard]
  const render = (shownCards: typeof cards) => {
    mountMessage(
      mode === '实时' ? (
        <LiveChatMessage
          message={{
            id: rootCard.executionId,
            role: 'assistant',
            parts: shownCards.map((card) =>
              toolOutput(card.executionId, card.toolName, { kind: 'card', card }),
            ),
          }}
          approval={approval}
          openPage={openPage}
        />
      ) : (
        <HistoryChatMessage
          message={{
            id: rootCard.executionId,
            role: 'assistant',
            sequence: 1,
            createdAt: '2026-12-06T12:00:00Z',
            content: { visibility: 'visible', parts: [] },
            toolCards: shownCards,
          }}
          approval={approval}
          openPage={openPage}
        />
      ),
    )
  }

  render([emptyChildCard])
  await expect.element(page.getByText(m.ai_tool_empty(), { exact: true })).toBeVisible()
  render(cards)
  await expect.element(page.getByText(m.ai_tool_empty(), { exact: true })).toBeVisible()
  await expect.element(page.getByRole('button', { name: /一级部门/ })).toBeVisible()
  await expect.element(page.getByRole('table').getByText('总公司')).toBeVisible()
})

const updateProposal = {
  version: 1,
  kind: 'update',
  actionLabel: '停用账号',
  target: { resourceType: 'user', resourceId: rootCard.executionId, displayName: '值班账号' },
  changes: [{ field: 'status', label: '启停状态', before: '启用中', after: '已停用' }],
  precondition: { expectedUpdatedAt: '2026-12-06T12:00:00Z', expectedValues: { status: 'active' } },
  riskNote: '该账号将无法登录。',
} satisfies AiWriteProposal

const createProposal = {
  version: 1,
  kind: 'create',
  actionLabel: '创建公告草稿',
  target: { resourceType: 'notice', parentResourceId: null, displayName: '维护公告' },
  previewFields: [{ field: 'content', label: '公告正文', value: '周一维护。' }],
} satisfies AiWriteProposal

function pendingCard(): ApprovalCard {
  return {
    ...rootCard,
    conversationId: rootCard.executionId,
    toolName: 'setUserStatus',
    riskTier: 'write',
    approvalStatus: 'pending',
    executionStatus: 'pending',
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    args: { status: 'disabled' },
    result: null,
  }
}

function toolOutput(
  toolCallId: string,
  toolName: string,
  output: AiToolExecutionOutput,
): AiUiMessage['parts'][number] {
  return {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state: 'output-available',
    input: {},
    output,
  }
}

function liveMessage(parts: AiUiMessage['parts']) {
  return (
    <LiveChatMessage
      message={{ id: rootCard.executionId, role: 'assistant', parts }}
      openPage={openPage}
      approval={approval}
    />
  )
}

test('实时审批卡展开更新差异和新建预览，冻结参数默认折叠', async () => {
  const render = mount()
  const update = { ...pendingCard(), proposal: updateProposal }
  const create = {
    ...pendingCard(),
    executionId: emptyChildCard.executionId,
    toolName: 'createNoticeDraft',
    proposal: createProposal,
  }
  render(
    liveMessage([
      toolOutput('update', update.toolName, { kind: 'card', card: update }),
      toolOutput('create', create.toolName, { kind: 'card', card: create }),
    ]),
  )

  const diff = page.getByRole('region', { name: m.ai_proposal_changes() })
  await expect.element(diff.getByText('停用账号')).toBeVisible()
  await expect.element(diff.getByText('值班账号')).toBeVisible()
  await expect.element(diff.getByText('启停状态')).toBeVisible()
  await expect.element(diff.getByRole('deletion')).toHaveTextContent('启用中')
  await expect.element(diff.getByRole('insertion')).toHaveTextContent('已停用')
  await expect
    .element(diff.getByText(m.ai_proposal_risk({ note: updateProposal.riskNote })))
    .toBeVisible()

  const preview = page.getByRole('region', { name: m.ai_proposal_preview() })
  await expect.element(preview.getByText('创建公告草稿')).toBeVisible()
  await expect.element(preview.getByText('维护公告')).toBeVisible()
  await expect.element(preview.getByText('公告正文')).toBeVisible()
  await expect.element(preview.getByText('周一维护。')).toBeVisible()
  const frozen = page.getByRole('button', { name: m.ai_approval_frozen_args() }).first()
  await expect.element(frozen).toHaveAttribute('aria-expanded', 'false')
  await frozen.click()
  await expect.element(page.getByText(/"status": "disabled"/)).toBeVisible()
})

test('可恢复错误随调用渲染，后续模型回复和自纠工具结果仍可显示', async () => {
  const render = mount()
  const error = {
    code: 'AMBIGUOUS_MATCH',
    message: '找到多个匹配部门。',
    hint: '请使用部门编码。',
    candidates: [{ id: rootCard.executionId, label: '研发部', code: 'RD' }],
    retryable: true,
  } satisfies AiActionableToolError
  const failed = toolOutput('first', 'queryUsers', { kind: 'recoverable_error', error })
  render(liveMessage([failed]))
  await expect.element(page.getByText(m.ai_execution_failed())).toBeVisible()
  await expect.element(page.getByRole('status').getByText(error.message)).toBeVisible()
  await expect.element(page.getByText(error.hint)).toBeVisible()
  await expect.element(page.getByText('研发部（RD）')).toBeVisible()
  expect(page.getByText(rootCard.executionId, { exact: false }).elements()).toHaveLength(0)

  render(
    liveMessage([
      failed,
      toolOutput('second', rootCard.toolName, { kind: 'card', card: rootCard }),
      { type: 'text', state: 'streaming', text: '已改用部门编码。' },
    ]),
  )
  await expect.element(page.getByText(error.message)).toBeVisible()
  await expect.element(page.getByRole('table').getByText('总公司')).toBeVisible()
  await expect.element(page.getByText('已改用部门编码。')).toBeVisible()
})

test('统计使用服务端独立总计，用户结果展示可用的用户和组织字段', async () => {
  const render = mount()
  const metrics = {
    ...rootCard,
    toolName: 'queryOrgMetrics',
    result: {
      countUnit: '每角色去重用户数',
      total: 3,
      items: [
        { key: 'reviewer', label: '审核员', code: 'reviewer', count: 2 },
        { key: 'operator', label: '运营员', code: 'operator', count: 2 },
      ],
    },
  }
  const users = {
    ...rootCard,
    toolName: 'queryUsers',
    result: {
      items: [{ username: 'reviewer01', departmentName: '运营部', roleCodes: ['reviewer'] }],
    },
  }
  render(
    liveMessage([
      toolOutput('metrics', metrics.toolName, { kind: 'card', card: metrics }),
      toolOutput('users', users.toolName, { kind: 'card', card: users }),
    ]),
  )
  await expect.element(page.getByRole('button', { name: /组织指标统计/ })).toBeVisible()
  await expect.element(page.getByText('每角色去重用户数')).toBeVisible()
  await expect.element(page.getByText('3', { exact: true })).toBeVisible()
  await expect.element(page.getByRole('row', { name: '审核员 reviewer 2' })).toBeVisible()
  await expect.element(page.getByRole('row', { name: '运营员 operator 2' })).toBeVisible()
  await expect.element(page.getByRole('row', { name: 'reviewer01 运营部 reviewer' })).toBeVisible()
})

test.each([
  ['queryDashboardStats', { scope: 'ops' }, '/system/ops-monitor'],
  ['queryOpsStatus', { kind: 'webhooks' }, '/system/webhooks'],
] as const)('%s 按卡片投影打开对应来源页', async (toolName, args, pathname) => {
  const render = mount()
  const open = vi.fn<(target: AiToolTarget) => void>()
  const card = { ...rootCard, toolName, args, result: { items: [] } }
  render(
    <LiveChatMessage
      message={{
        id: card.executionId,
        role: 'assistant',
        parts: [toolOutput('source', toolName, { kind: 'card', card })],
      }}
      approval={approval}
      openPage={open}
    />,
  )
  await page.getByRole('button', { name: m.ai_tool_open() }).click()
  expect(open).toHaveBeenCalledExactlyOnceWith({ pathname })
})

test('审计详情只在服务端提供提案时展示差异', async () => {
  const render = mount()
  const execution = {
    visibility: 'visible',
    id: rootCard.executionId,
    conversationId: rootCard.executionId,
    actorId: rootCard.executionId,
    messageId: null,
    toolCallId: 'audit-call',
    departmentId: null,
    toolName: 'setUserStatus',
    riskTier: 'write',
    requiredPermission: 'user:write',
    argsJson: null,
    approvalStatus: 'approved',
    approvedBy: null,
    approvedAt: null,
    expiresAt: null,
    executionStatus: 'succeeded',
    resultSummary: null,
    errorCode: null,
    errorMessage: null,
    durationMs: null,
    traceId: 'audit-trace',
    createdAt: '2026-12-06T12:00:00Z',
    updatedAt: '2026-12-06T12:00:00Z',
    auditLogIds: [],
  } satisfies VisibleAuditExecution
  const renderAudit = (proposal: AiWriteProposal | null | undefined) =>
    render(<AuditExecutionCard execution={{ ...execution, proposal }} onOpenLog={() => {}} />)
  renderAudit(updateProposal)
  await expect.element(page.getByRole('region', { name: m.ai_proposal_changes() })).toBeVisible()
  await expect.element(page.getByText('值班账号')).toBeVisible()
  for (const missing of [null, undefined]) {
    renderAudit(missing)
    expect(page.getByText(m.ai_audit_execution_id()).elements()).toHaveLength(1)
    expect(page.getByRole('region', { name: m.ai_proposal_changes() }).elements()).toHaveLength(0)
    expect(page.getByText('值班账号').elements()).toHaveLength(0)
  }
})

test('当轮资料工具还在流中时不提前启动引用读取或提供即将卸载的按钮', async () => {
  const render = mount()
  const fetcher = vi.spyOn(window, 'fetch').mockRejectedValue(new Error('尚未核权'))
  onTestFinished(() => fetcher.mockRestore())
  const card = {
    ...rootCard,
    toolName: 'queryDocuments',
    result: { sources: [{ ref: 'opaque', revision: 'one', first: 1, last: 1 }] },
  }
  const output = toolOutput('document', card.toolName, { kind: 'card', card })
  expect(getLiveToolCard(output)).toMatchObject({ toolName: card.toolName })
  render(liveMessage([output]))
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(fetcher).not.toHaveBeenCalled()
})

test('混合业务卡和资料卡只保留当轮定位，其他工具须在原消息逐一通过回放核验', () => {
  const hidden = { visibility: 'hidden', notice: '历史业务数据已隐藏' } as const
  const id = crypto.randomUUID()
  const message = {
    id,
    role: 'assistant',
    sequence: 2,
    content: hidden,
    createdAt: '2026-12-06T12:00:00Z',
    toolCards: [rootCard, hidden],
  } as const
  const locator = { ref: 'opaque-ticket', revision: 'one', first: 1, last: 1 }
  const card = {
    ...emptyChildCard,
    toolName: 'queryDocuments',
    result: { sources: [locator], text: '工具中的正文' },
    args: { query: '原始参数' },
  }
  const current = getTurnDiagnosis({
    id,
    role: 'assistant',
    parts: [
      toolOutput('query', rootCard.toolName, { kind: 'card', card: rootCard }),
      toolOutput('document', card.toolName, { kind: 'card', card }),
      { type: 'text', text: '请按引用中的条件核对。' },
    ],
  })
  expect(current?.documents).toHaveLength(1)
  expect(JSON.stringify(current)).not.toMatch(/工具中的正文|原始参数|总公司/u)
  const valid = withTurnDiagnosis({ ...message, toolCards: [rootCard, hidden] }, current)
  expect(valid.content.visibility).toBe('visible')
  expect(valid.toolCards).toMatchObject([
    rootCard,
    { toolName: 'queryDocuments', args: null, result: { sources: [locator] } },
  ])
  for (const invalid of [
    { ...message, toolCards: [hidden, hidden] },
    { ...message, toolCards: [emptyChildCard, hidden] },
    { ...message, id: crypto.randomUUID(), toolCards: [rootCard, hidden] },
  ]) {
    expect(withTurnDiagnosis(invalid, current)).toEqual(invalid)
  }
})

test('旧正文和多张隐藏卡只提示一次，可见卡仍可展开。新目录仅主动点击才重新查询', async () => {
  const render = mount()
  const hidden = { visibility: 'hidden', notice: '历史业务数据已隐藏' } as const
  const message = {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    createdAt: '2027-01-02T00:00:00Z',
    sequence: 2,
    content: hidden,
    toolCards: [hidden, rootCard, hidden],
  }
  const browse = vi.fn<() => void>()
  render(
    <HistoryChatMessage
      message={message}
      openPage={openPage}
      approval={approval}
      onBrowse={browse}
    />,
  )
  await expect.element(page.getByText(m.ai_tool_hidden())).toBeVisible()
  expect(page.getByText(m.ai_tool_hidden()).elements()).toHaveLength(1)
  await expect.element(page.getByText('总公司')).toBeVisible()
  expect(page.getByText(m.ai_browse_again()).elements()).toHaveLength(0)
  render(
    <HistoryChatMessage
      message={{ ...message, currentOnly: 'catalog', toolCards: [hidden] }}
      openPage={openPage}
      approval={approval}
      onBrowse={browse}
    />,
  )
  await expect.element(page.getByText(m.ai_turn_only())).toBeVisible()
  expect(browse).not.toHaveBeenCalled()
  await page.getByRole('button', { name: m.ai_browse_again() }).click()
  expect(browse).toHaveBeenCalledOnce()
})
