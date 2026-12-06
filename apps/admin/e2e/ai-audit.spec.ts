import { expect, test, type Page } from '@playwright/test'

import { ADMIN_PROFILE, MEMBER_PROFILE, installMockApi } from './fixtures/mock-api'

const firstId = '0195b4e2-0000-7000-8000-000000000711'
const secondId = '0195b4e2-0000-7000-8000-000000000712'
const executionId = '0195b4e2-0000-7000-8000-000000000721'
const secondExecutionId = '0195b4e2-0000-7000-8000-000000000722'
const firstLogId = '0195b4e2-0000-7000-8000-000000000601'
const secondLogId = '0195b4e2-0000-7000-8000-000000000602'
const timestamp = '2026-11-25T00:00:00Z'
const auditTitle = '审计变更快照 Diff'
const hidden = { visibility: 'hidden', notice: '历史业务数据已隐藏' }
type Role = 'admin' | 'department' | 'employee'

function conversation(id: string, title: string, profile: typeof ADMIN_PROFILE) {
  return {
    id,
    title,
    userId: profile.user.id,
    departmentId: profile.department.id,
    status: 'active',
    modelId: 'test',
    messageCount: 3,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastMessageAt: timestamp,
    deletedAt: null,
    entryRoute: '/system/users',
    totalInputTokens: 20,
    totalOutputTokens: 10,
  }
}

function execution(id: string, conversationId: string, messageId: string, auditLogId: string) {
  return {
    visibility: 'visible',
    id,
    conversationId,
    messageId,
    toolCallId: 'write-flow',
    toolName: 'setUserStatus',
    actorId: MEMBER_PROFILE.user.id,
    departmentId: MEMBER_PROFILE.department.id,
    riskTier: 'write',
    requiredPermission: 'user:write',
    approvalStatus: 'approved',
    executionStatus: 'succeeded',
    argsJson: { status: 'disabled' },
    resultSummary: { status: 'disabled' },
    approvedBy: MEMBER_PROFILE.user.id,
    approvedAt: timestamp,
    expiresAt: timestamp,
    errorCode: null,
    errorMessage: null,
    durationMs: 10,
    traceId: 'trace-audit-001',
    auditLogIds: [auditLogId],
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

async function installAuditApi(
  page: Page,
  role: Role,
  businessRead = role === 'admin',
  scope: { narrowed?: boolean; hold?: Promise<void> } = {},
) {
  const calls: { procedure: string; input: Record<string, unknown> }[] = []
  const own = conversation(firstId, '研发会话', MEMBER_PROFILE)
  const other = conversation(secondId, '总公司会话', ADMIN_PROFILE)
  const visibleConversations = role === 'admin' ? [own, other] : [own]
  const tools = [
    execution(executionId, firstId, firstId, firstLogId),
    execution(secondExecutionId, secondId, secondId, secondLogId),
  ]
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', async (route) => {
    const profile = role === 'admin' ? ADMIN_PROFILE : MEMBER_PROFILE
    await route.fulfill({
      json: {
        json: {
          ...profile,
          roles: role === 'department' ? ['department_admin'] : profile.roles,
          dataScope: role === 'department' ? 'DEPT_ONLY' : profile.dataScope,
          permissions: [
            ...profile.permissions.filter((permission) => permission !== 'audit:read'),
            ...(role !== 'employee' ? ['ai:audit:read'] : []),
            ...(businessRead ? ['audit:read'] : []),
          ],
        },
      },
    })
  })
  await page.route('**/api/rpc/admin/auditLogs/getById', async (route) => {
    const input: { json: { id: string } } = route.request().postDataJSON()
    calls.push({ procedure: 'getById', input: input.json })
    if (!businessRead || role !== 'admin') {
      return route.fulfill({
        status: 403,
        json: {
          json: { defined: true, code: 'FORBIDDEN', status: 403, message: '单条业务审计越权' },
        },
      })
    }
    if (input.json.id === firstLogId) {
      return route.fallback()
    }
    return route.fulfill({
      json: {
        json: {
          id: secondLogId,
          actorId: ADMIN_PROFILE.user.id,
          actorName: '总公司管理员',
          departmentId: ADMIN_PROFILE.department.id,
          action: 'user.update',
          resourceType: 'user',
          resourceId: ADMIN_PROFILE.user.id,
          traceId: 'trace-audit-001',
          ipAddress: null,
          userAgent: null,
          beforeSnapshot: { value: '精确快照二' },
          afterSnapshot: { value: '已更新的精确快照二' },
          createdAt: timestamp,
        },
      },
    })
  })
  await page.route('**/api/rpc/admin/ai/**', async (route) => {
    const procedure = route.request().url().split('/ai/').at(-1) ?? ''
    const input: Record<string, unknown> = route.request().postDataJSON()?.json ?? {}
    calls.push({ procedure, input })
    const ok = (data: unknown) => route.fulfill({ json: { json: data } })
    if (procedure === 'listAuditConversations') {
      const items = visibleConversations.filter(({ title }) =>
        title.includes(typeof input.keyword === 'string' ? input.keyword : ''),
      )
      return ok({
        items,
        pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 },
      })
    }
    if (procedure === 'listAuditMessages') {
      const tool = input.id === secondId ? tools[1]! : tools[0]!
      const row = {
        id: tool.messageId,
        sequence: 3,
        visibility: 'visible',
        role: 'assistant',
        createdAt: timestamp,
        departmentId: MEMBER_PROFILE.department.id,
        parts: [
          { type: 'text', text: '审批执行结果' },
          { type: 'dynamic-tool', executionId: tool.id },
        ],
        sourceExecutionIds: [tool.id],
        searchText: '',
        pageContext: null,
        modelId: 'test',
        finishReason: 'stop',
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: null,
        traceId: 'trace-audit-001',
        auditLogIds: tool.auditLogIds,
      }
      const transferred =
        role === 'admin'
          ? {
              ...row,
              id: secondId,
              sequence: 2,
              auditLogIds: [],
              parts: [{ type: 'text', text: '调岗前原文' }],
            }
          : { ...hidden, id: secondId, sequence: 2 }
      const older = input.cursor === 'older-message'
      return ok({
        items: older
          ? [
              {
                ...row,
                id: executionId,
                sequence: 1,
                parts: [{ type: 'text', text: '更早的会话消息' }],
                auditLogIds: [],
              },
            ]
          : [row, transferred],
        nextCursor: older ? null : 'older-message',
        hasMore: !older,
      })
    }
    if (procedure === 'listAuditToolExecutions') {
      await scope.hold
      const filtered = tools.filter(
        (item) =>
          (!input.conversationId || item.conversationId === input.conversationId) &&
          (!input.auditLogId || item.auditLogIds.some((id) => id === input.auditLogId)) &&
          (!input.toolName || item.toolName === input.toolName) &&
          (!input.riskTier || item.riskTier === input.riskTier) &&
          (!input.approvalStatus || item.approvalStatus === input.approvalStatus) &&
          (!input.executionStatus || item.executionStatus === input.executionStatus),
      )
      const items = filtered.map((item) =>
        (scope.narrowed || role === 'department') && item.conversationId === secondId
          ? hidden
          : item,
      )
      return ok({
        items,
        pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 },
      })
    }
    return route.fallback()
  })
  return calls
}

test('工具流水刷新后清除越界执行单和已打开的旧工具详情', async ({ page }) => {
  const scope: { narrowed?: boolean; hold?: Promise<void> } = {}
  const calls = await installAuditApi(page, 'admin', true, scope)
  await page.goto('/audit/ai')
  await page.getByRole('tab', { name: '工具调用与审批流水' }).click()
  await page
    .getByRole('row', { name: new RegExp(secondLogId) })
    .getByRole('button', { name: '查看执行单' })
    .click()
  const detail = page.getByRole('dialog', { name: '查看执行单' })
  await expect(detail.getByText(secondExecutionId, { exact: true })).toBeVisible()
  const refetch = Promise.withResolvers<void>()
  const previousCalls = calls.filter(
    ({ procedure }) => procedure === 'listAuditToolExecutions',
  ).length
  scope.hold = refetch.promise
  scope.narrowed = true
  try {
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true })),
    )
    await expect
      .poll(() => calls.filter(({ procedure }) => procedure === 'listAuditToolExecutions').length)
      .toBeGreaterThan(previousCalls)
    await expect(detail.getByText(secondExecutionId, { exact: true })).toHaveCount(0)
  } finally {
    refetch.resolve()
  }
  await expect(detail).toBeHidden()
  await expect(page.getByRole('button', { name: secondLogId })).toHaveCount(0)
  await expect(page.getByRole('button', { name: firstLogId })).toBeVisible()
})

test('普通员工看不到审计导航，直达路由在发起审计查询前返回 403', async ({ page }) => {
  const calls = await installAuditApi(page, 'employee')
  await page.goto('/')
  await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
  await expect(page.getByRole('link', { name: 'AI 交互审计' })).toHaveCount(0)
  await page.goto('/audit/ai')
  await expect(page).toHaveURL(/\/403$/)
  await expect(page.getByRole('heading', { name: '403' })).toBeVisible()
  expect(calls).toEqual([])
})

test('超管可筛选会话、游标回放并双向精确下钻同 trace 的两笔审计', async ({ page }) => {
  const calls = await installAuditApi(page, 'admin')
  await page.goto('/')
  await page.getByRole('link', { name: 'AI 交互审计' }).click()
  await expect(page.getByRole('tab', { name: '会话审计' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('row', { name: /总公司会话/ })).toBeVisible()
  await page.getByRole('textbox', { name: '搜索会话标题' }).fill('研发')
  await expect(page.getByRole('row', { name: /总公司会话/ })).toHaveCount(0)
  await page
    .getByRole('row', { name: /研发会话/ })
    .getByRole('button', { name: '回放会话' })
    .click()
  const replay = page.getByRole('dialog', { name: '回放会话' })
  await expect(replay.getByText('调岗前原文')).toBeVisible()
  await replay.getByRole('button', { name: '加载更早消息' }).click()
  await expect(replay.getByText('更早的会话消息')).toBeVisible()
  expect(calls).toContainEqual({
    procedure: 'listAuditMessages',
    input: { id: firstId, limit: 30, cursor: 'older-message' },
  })
  await replay.getByRole('button', { name: firstLogId }).click()
  const snapshot = page.getByRole('dialog', { name: auditTitle })
  await expect(snapshot.getByText('变更前（Before）')).toBeVisible()
  await snapshot.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(replay.getByText('更早的会话消息')).toBeVisible()
  await replay.getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByRole('tab', { name: '工具调用与审批流水' }).click()
  await expect(page.getByRole('tab', { name: '工具调用与审批流水' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  const advancedFilters = page.getByTitle('展开进阶筛选')
  const rightToolbarButtons = page.locator('.list-toolbar-actions').getByRole('button')
  await expect(rightToolbarButtons.nth(0)).toHaveAttribute('title', '展开进阶筛选')
  await expect(rightToolbarButtons.nth(1)).toHaveAccessibleName('显示设置')
  const logIdFilter = page.getByRole('textbox', { name: '按业务审计日志 ID 筛选' })
  const riskFilter = page.getByRole('combobox', { name: '全部风险层级' })
  const executionFilter = page.getByRole('combobox', { name: '全部执行状态' })
  await expect(page.getByRole('textbox', { name: '按工具名筛选' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: '全部审批状态' })).toBeVisible()
  await expect(logIdFilter).toBeHidden()
  await expect(riskFilter).toBeHidden()
  await expect(executionFilter).toBeHidden()
  await advancedFilters.click()
  await riskFilter.click()
  await page.getByRole('option', { name: '写操作 · Tier 2' }).click()
  await expect(executionFilter).toBeVisible()
  await logIdFilter.fill(secondLogId)
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await expect(advancedFilters).toHaveText('筛选2')
  await expect(page.getByRole('button', { name: firstLogId })).toHaveCount(0)
  await page.getByRole('button', { name: secondLogId }).click()
  await expect(snapshot.getByText(/已更新的精确快照二/)).toBeVisible()
  expect(
    calls.filter(({ procedure }) => procedure === 'getById').map(({ input }) => input.id),
  ).toEqual([firstLogId, secondLogId])
  await snapshot.getByRole('button', { name: '关闭', exact: true }).click()
  await advancedFilters.click()
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await expect(advancedFilters).toHaveText('筛选')
  await expect(page.getByRole('button', { name: firstLogId })).toBeVisible()

  await page.getByRole('link', { name: '审计日志', exact: true }).click()
  await page.getByRole('button', { name: '查看 Diff' }).click()
  await snapshot.getByRole('link', { name: /查看 AI 审批单/ }).click()
  await expect(page).toHaveURL(new RegExp(`/audit/ai\\?.*executionId=${executionId}`))
  await expect(replay.getByRole('heading', { name: '关联执行单' })).toBeVisible()
  await expect(replay.getByText(executionId, { exact: true }).first()).toBeVisible()
  await expect(replay.getByText(secondExecutionId, { exact: true })).toHaveCount(0)
  expect(calls).toContainEqual({
    procedure: 'listAuditToolExecutions',
    input: { auditLogId: firstLogId, conversationId: firstId, page: 1, pageSize: 20 },
  })
})

for (const businessRead of [false, true]) {
  test(`部门管理员逐条回放隔离数据，业务快照缺权受控降级（audit:read=${businessRead}）`, async ({
    page,
  }) => {
    const calls = await installAuditApi(page, 'department', businessRead)
    await page.goto('/audit/ai')
    await expect(page.getByRole('row', { name: /研发会话/ })).toBeVisible()
    await expect(page.getByRole('row', { name: /总公司会话/ })).toHaveCount(0)
    await page.getByRole('button', { name: '回放会话' }).click()
    const replay = page.getByRole('dialog', { name: '回放会话' })
    await expect(replay.getByText('历史业务数据已隐藏')).toBeVisible()
    await expect(replay.getByText('调岗前原文')).toHaveCount(0)
    await replay.getByRole('button', { name: firstLogId }).click()
    const snapshot = page.getByRole('dialog', { name: auditTitle })
    await expect(snapshot.getByText('无权查看此业务审计日志。')).toBeVisible()
    await expect(snapshot.getByText('变更前（Before）')).toHaveCount(0)
    expect(calls.filter(({ procedure }) => procedure === 'getById')).toHaveLength(
      businessRead ? 1 : 0,
    )
    await snapshot.getByRole('button', { name: '关闭', exact: true }).click()
    await replay.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByRole('tab', { name: '工具调用与审批流水' }).click()
    await expect(page.getByText('历史业务数据已隐藏')).toBeVisible()
    await expect(page.getByRole('button', { name: secondLogId })).toHaveCount(0)
  })
}
