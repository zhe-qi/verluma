import '@/styles/index.css'

import { AuditExecutionCard, type VisibleAuditExecution } from '@/features/ai-audit/audit-execution'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { AiActionableToolError, AiToolCard, AiWriteProposal } from '@verluma/contract'

import type { ApprovalCard } from './approval'
import {
  HistoryChatMessage,
  LiveChatMessage,
  ReadToolCard,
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
            parts: shownCards.map((card) => ({
              type: 'dynamic-tool',
              toolName: card.toolName,
              toolCallId: card.executionId,
              state: 'output-available',
              input: {},
              output: card,
            })),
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
  output: unknown,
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

test('旧版待审批卡提示重新发起，有写权限也只能拒绝', async () => {
  const previous = useAuthStore.getState()
  useAuthStore.setState({
    auth: {
      ...previous.auth,
      user: {
        id: rootCard.executionId,
        username: null,
        name: '测试管理员',
        avatarUrl: null,
        departmentName: null,
        dataScope: 'ALL',
        roles: [],
        permissions: ['ai:mutate', 'user:write'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  onTestFinished(() => useAuthStore.setState(previous))
  const render = mount()
  const onDecision = vi.fn<ApprovalControls['onDecision']>()
  const card = { ...pendingCard(), legacyPendingNotice: '该审批单来自旧版本，请重新发起' }
  render(<ReadToolCard card={card} openPage={openPage} approval={{ ...approval, onDecision }} />)
  await expect.element(page.getByRole('status')).toHaveTextContent(m.ai_approval_legacy_pending())
  await expect.element(page.getByRole('button', { name: m.ai_approval_confirm() })).toBeDisabled()
  await page.getByRole('button', { name: m.ai_approval_reject() }).click()
  expect(onDecision).toHaveBeenCalledExactlyOnceWith(card, 'reject-tool')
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
      toolOutput('metrics', metrics.toolName, metrics),
      toolOutput('users', users.toolName, users),
    ]),
  )
  await expect.element(page.getByRole('button', { name: /组织指标统计/ })).toBeVisible()
  await expect.element(page.getByText('每角色去重用户数')).toBeVisible()
  await expect.element(page.getByText('3', { exact: true })).toBeVisible()
  await expect.element(page.getByRole('row', { name: '审核员 reviewer 2' })).toBeVisible()
  await expect.element(page.getByRole('row', { name: '运营员 operator 2' })).toBeVisible()
  await expect.element(page.getByRole('row', { name: 'reviewer01 运营部 reviewer' })).toBeVisible()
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
