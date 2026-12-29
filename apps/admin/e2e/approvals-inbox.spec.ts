import { expect, test, type Page, type Route } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const date = '2026-11-25T00:00:00Z'
const uuid = (number: number) => `0195b4e2-0000-7000-8000-${String(number).padStart(12, '0')}`
const definitionId = uuid(1000)
const nodeId = uuid(1001)
const businessId = uuid(2000)
const applicantId = ADMIN_PROFILE.user.id

function summary(number: number) {
  return {
    id: uuid(number),
    definitionId,
    definitionName: '发布流程',
    version: 1,
    businessType: 'notice.publish',
    businessId,
    businessVersion: 'test-version',
    applicantId,
    summary: `审批记录 ${number}`,
    status: 'pending',
    executionStatus: 'none',
    executionError: null,
    resubmissionOf: null,
    createdAt: date,
    updatedAt: date,
  }
}

function ok(route: Route, response: unknown) {
  return route.fulfill({ json: { json: response } })
}

function rpcInput<Input>(route: Route) {
  return (route.request().postDataJSON() as { json: Input }).json
}

async function installApprovalsUser(page: Page) {
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    ok(route, {
      ...ADMIN_PROFILE,
      permissions: [
        ...ADMIN_PROFILE.permissions,
        'notice:read',
        'notice:write',
        'approval:design',
        'export:read',
        'export:create',
        'approval:read',
        'approval:start',
        'approval:vote',
        'approval:retry',
      ],
    }),
  )
}

test('审批中心默认全部状态，在表格外按状态筛选并重置分页', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批中心接口模拟')
  await installApprovalsUser(page)
  await page.route('**/api/rpc/admin/approvals/counts', (route) =>
    ok(route, { pending: 32, unread: 0 }),
  )

  const requests: { page: number; status?: string }[] = []
  await page.route('**/api/rpc/admin/approvals/list', (route) => {
    const {
      page: pageNumber,
      pageSize,
      status,
    } = rpcInput<{ page: number; pageSize: number; status?: string }>(route)
    requests.push({ page: pageNumber, status })
    return ok(route, {
      items: status
        ? [{ ...summary(61), status }]
        : Array.from({ length: pageNumber === 1 ? 20 : 2 }, (_, index) =>
            summary((pageNumber - 1) * pageSize + index + 1),
          ),
      pagination: {
        page: pageNumber,
        pageSize,
        total: status ? 1 : 22,
        totalPages: status ? 1 : 2,
      },
    })
  })

  await page.goto('/approvals')
  const table = page.getByRole('table')
  const filter = page.getByRole('combobox', { name: '全部状态' })
  await expect(table.getByRole('columnheader', { name: '审批事项' })).toBeVisible()
  await expect(table.getByRole('columnheader', { name: '操作' })).toBeVisible()
  await expect(filter).toHaveText('全部状态')
  await expect(table.getByRole('button', { name: '审批记录 1', exact: true })).toBeVisible()
  expect(requests).toEqual([{ page: 1, status: undefined }])
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(table.getByRole('button', { name: '审批记录 21', exact: true })).toBeVisible()
  await filter.click()
  await expect(page.getByRole('option')).toHaveText(['全部状态', '审批中', '已通过', '已驳回'])
  await page.getByRole('option', { name: '已通过' }).click()
  await expect(table.getByRole('button', { name: '审批记录 61' })).toBeVisible()
  expect(requests).toEqual([
    { page: 1, status: undefined },
    { page: 2, status: undefined },
    { page: 1, status: 'approved' },
  ])
})

test('审批通知独立未读计数，滚动后从通知打开共享详情', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批通知接口模拟')
  await installApprovalsUser(page)
  let unread = 1
  const requestedCursors: (string | undefined)[] = []
  const readIds: string[] = []
  await page.route('**/api/rpc/admin/notifications/unreadSummary', (route) =>
    ok(route, { totalUnreadCount: 0, personalUnreadCount: 0, noticeUnreadCount: 0 }),
  )
  await page.route('**/api/rpc/admin/notifications/list', (route) =>
    ok(route, { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } }),
  )
  await page.route('**/api/rpc/admin/approvals/counts', (route) =>
    ok(route, { pending: 7, unread }),
  )
  await page.route('**/api/rpc/admin/approvals/list', (route) =>
    ok(route, { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } }),
  )
  await page.route('**/api/rpc/admin/approvals/listNotifications', (route) => {
    const { cursor } = rpcInput<{ cursor?: string }>(route)
    requestedCursors.push(cursor)
    const numbers = cursor ? [21] : Array.from({ length: 20 }, (_, index) => index + 1)
    return ok(route, {
      items: numbers.map((number) => ({
        id: uuid(3000 + number),
        instanceId: uuid(number),
        kind: 'assigned',
        title: number === 1 ? '收到审批待办' : `审批消息 ${number}`,
        content: number === 1 ? '打开审批中心查看详情。' : '需要关注的审批',
        readAt: number === 21 && unread ? null : date,
        createdAt: date,
      })),
      hasMore: !cursor,
      nextCursor: cursor ? null : 'notifications-next',
    })
  })
  await page.route('**/api/rpc/admin/approvals/readNotification', (route) => {
    const { id } = rpcInput<{ id: string }>(route)
    readIds.push(id)
    unread = 0
    return ok(route, { id })
  })
  await page.route('**/api/rpc/admin/approvals/detail', (route) => {
    const { id } = rpcInput<{ id: string }>(route)
    expect(id).toBe(uuid(21))
    return ok(route, {
      ...summary(21),
      graph: { version: 3, steps: [], transitions: [] },
      currentNodeId: nodeId,
      nodes: [
        {
          id: nodeId,
          stepId: 'review',
          title: '复核资料',
          quorum: 1,
          status: 'active',
          deadlineAt: date,
          createdAt: date,
          assignees: [applicantId],
          votes: [],
        },
      ],
      events: [],
      canVote: true,
      canRemind: false,
      canWithdraw: false,
      canResubmit: false,
      canRetry: false,
    })
  })

  await page.goto('/')
  const bell = page.getByRole('button', { name: /消息中心/ })
  await expect(bell).toHaveText(/1/)
  await bell.click()
  const tabList = page.getByRole('tablist', { name: '消息分类' })
  const notificationTab = page.getByRole('tab', { name: /审批通知/ })
  await expect(tabList.getByRole('tab')).toHaveText([/^站内消息/, /^系统公告/, /^审批通知.*1$/])
  expect(requestedCursors).toEqual([])
  await notificationTab.click()
  const first = page.getByRole('button', { name: /^收到审批待办 / })
  await expect(first).toBeVisible()
  expect(requestedCursors).toEqual([undefined])
  const list = page.locator('[data-slot="inbox-scroll"]:visible')
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  const target = page.getByRole('button', { name: /^审批消息 21 / })
  await target.click()
  await expect(page).toHaveURL(new RegExp(`/approvals\\?id=${uuid(21)}`))
  await expect(page.getByRole('dialog', { name: '审批详情' }).getByText('复核资料')).toBeVisible()
  expect(readIds).toEqual([uuid(3021)])
  await page.getByRole('dialog', { name: '审批详情' }).getByRole('button', { name: '关闭' }).click()
  await expect(bell).toHaveText('消息中心')
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveText('全部状态')

  await page.getByRole('button', { name: '切换语言' }).click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.getByRole('button', { name: 'Notifications' }).click()
  await page.getByRole('tab', { name: 'Approval notifications' }).click()
  await expect(page.getByRole('button', { name: /^New approval task / })).toContainText(
    'Open Approvals to view details.',
  )
  await expect(page.getByRole('button', { name: /^审批消息 2 / })).toContainText('需要关注的审批')
})

async function installApprovalDraft(page: Page, subjectId: string) {
  await page.route('**/api/rpc/admin/notices/list', (route) =>
    ok(route, {
      approvalRequired: true,
      items: [
        {
          id: subjectId,
          title: '送审草稿',
          noticeType: 'announcement',
          targetScope: 'all',
          targetDepartmentIds: [],
          targetRoleIds: [],
          isPinned: false,
          status: 'draft',
          publishedAt: null,
          revokedAt: null,
          publisherId: null,
          publisherName: null,
          readCount: 0,
          createdAt: date,
          updatedAt: date,
        },
      ],
      pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
    }),
  )
}

test('公告启用审批时，只有公告写权限不能发起审批或直接发布', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用公告接口模拟')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    ok(route, { ...ADMIN_PROFILE, permissions: ['notice:read', 'notice:write'] }),
  )
  await installApprovalDraft(page, uuid(91))
  await page.goto('/system/notices')
  const draft = page.getByRole('row', { name: /送审草稿/ })
  await expect(draft.getByRole('button', { name: '编辑' })).toBeVisible()
  await expect(draft.getByRole('button', { name: '删除' })).toBeVisible()
  await expect(draft.getByRole('button', { name: /提交审批|发布|更多操作/ })).toHaveCount(0)
})

test('发起、催办、投票、撤回重提和执行重试使用同一详情', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批实例接口模拟')
  await page.clock.install()
  await installApprovalsUser(page)
  const subjectId = uuid(91)
  const businessType = 'notice.publish'
  await installApprovalDraft(page, subjectId)
  const startedId = uuid(81)
  const restartedId = uuid(82)
  const operations: string[] = []
  let activeNodeId = nodeId
  let hasVote = false
  let canWithdraw = true
  let withdrawn = false
  let retried = false

  await page.route('**/api/rpc/admin/approvals/**', (route) => {
    const path = new URL(route.request().url()).pathname.split('/').at(-1)
    switch (path) {
      case 'counts':
        return ok(route, { pending: 0, unread: 0 })
      case 'list': {
        const started = operations.includes('start')
        return ok(route, {
          items: started ? [summary(81)] : [],
          pagination: {
            page: 1,
            pageSize: 20,
            total: started ? 1 : 0,
            totalPages: started ? 1 : 0,
          },
        })
      }
      case 'start': {
        const input = rpcInput<{ resubmissionOf?: string }>(route)
        if (input.resubmissionOf) {
          operations.push('resubmit')
          expect(input).toEqual({
            businessType,
            businessId: subjectId,
            resubmissionOf: startedId,
          })
          return ok(route, { id: restartedId })
        }
        operations.push('start')
        expect(input).toEqual({ businessType, businessId: subjectId })
        return ok(route, { id: startedId })
      }
      case 'detail': {
        const { id } = rpcInput<{ id: string }>(route)
        const isResubmission = id === restartedId
        const active = !withdrawn && !isResubmission
        return ok(route, {
          ...summary(isResubmission ? 82 : 81),
          businessId: subjectId,
          businessType,
          status: isResubmission ? 'approved' : withdrawn ? 'withdrawn' : 'pending',
          executionStatus: isResubmission ? (retried ? 'succeeded' : 'failed') : 'none',
          executionError: isResubmission && !retried ? '执行失败，等待重试' : null,
          resubmissionOf: isResubmission ? startedId : null,
          version: isResubmission ? 2 : 1,
          graph: { version: 3, steps: [], transitions: [] },
          currentNodeId: active ? activeNodeId : null,
          nodes: [],
          events: [],
          canRemind: active,
          canVote: active && !hasVote,
          canWithdraw: active && canWithdraw,
          canResubmit: withdrawn && !isResubmission,
          canRetry: isResubmission && !retried,
        })
      }
      case 'remind':
        operations.push('remind')
        expect(rpcInput(route)).toEqual({ id: startedId, nodeId })
        return ok(route, { id: startedId })
      case 'vote':
        operations.push('vote')
        expect(rpcInput(route)).toEqual({
          id: startedId,
          nodeId: activeNodeId,
          decision: 'reject',
          reason: '补齐资料',
        })
        hasVote = true
        return ok(route, { id: startedId })
      case 'withdraw':
        operations.push('withdraw')
        expect(rpcInput(route)).toEqual({ id: startedId })
        withdrawn = true
        return ok(route, { id: startedId })
      case 'retry':
        operations.push('retry')
        expect(rpcInput(route)).toEqual({ id: restartedId })
        retried = true
        return ok(route, { id: restartedId })
      default:
        return route.fallback()
    }
  })

  await page.goto('/system/notices')
  await page
    .getByRole('row', { name: /送审草稿/ })
    .getByRole('button', { name: '更多操作' })
    .click()
  await page.getByRole('menuitem', { name: '提交审批' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '提交审批' }).click()
  await expect.poll(() => operations).toEqual(['start'])
  await page.goto('/approvals')
  const detail = page.getByRole('dialog', { name: '审批详情' })
  await page
    .getByRole('row', { name: /审批记录 81/ })
    .getByRole('button', { name: '查看详情' })
    .click()
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: '催办' }).click()
  await expect.poll(() => operations).toEqual(['start', 'remind'])
  await detail.getByRole('button', { name: '投驳回票' }).click()
  await expect(detail.getByText('驳回须填写审批意见。')).toBeVisible()
  expect(operations).toEqual(['start', 'remind'])
  const reason = detail.getByRole('textbox', { name: '审批意见' })
  await reason.fill('只给上一节点的意见')
  activeNodeId = uuid(1002)
  await page.clock.fastForward(10_000)
  await expect(reason).toHaveValue('')
  await reason.fill('补齐资料')
  await detail.getByRole('button', { name: '投驳回票' }).click()
  await expect(detail.getByRole('button', { name: '投驳回票' })).toBeHidden()
  await detail.getByRole('button', { name: '撤回' }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  // 节点交接期间暂不可撤回。后续节点恢复操作时也不能沿用前一节点的确认。
  canWithdraw = false
  await page.clock.fastForward(10_000)
  await expect(confirm).toBeHidden()
  canWithdraw = true
  await page.clock.fastForward(10_000)
  await expect(detail.getByRole('button', { name: '撤回' })).toBeVisible()
  await expect(confirm).toBeHidden()
  await detail.getByRole('button', { name: '撤回' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '撤回' }).click()
  await detail.getByRole('button', { name: '重新发起' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '重新发起' }).click()
  await expect(detail.getByText(/发布流程 · 版本 2/)).toBeVisible()
  await expect(detail.getByText(`重新发起自 ${startedId}`)).toBeVisible()
  await detail.getByRole('button', { name: '重试业务执行' }).click()
  await expect(detail.getByText('执行成功')).toBeVisible()
  expect(operations).toEqual(['start', 'remind', 'vote', 'withdraw', 'resubmit', 'retry'])
})

test('审批详情失去访问权时隐藏旧内容和操作，重试只重新读取详情', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用审批实例接口模拟')
  await installApprovalsUser(page)
  const instance = summary(83)
  let denied = false
  let attempts = 0
  await page.route('**/api/rpc/admin/approvals/counts', (route) =>
    ok(route, { pending: 0, unread: 0 }),
  )
  await page.route('**/api/rpc/admin/approvals/list', (route) =>
    ok(route, { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } }),
  )
  await page.route('**/api/rpc/admin/approvals/detail', (route) =>
    denied
      ? route.fulfill({
          status: 404,
          json: { json: { defined: true, code: 'NOT_FOUND', status: 404, message: '审批不存在' } },
        })
      : ok(route, {
          ...instance,
          status: 'approved',
          executionStatus: 'failed',
          executionError: '旧的执行记录',
          graph: { version: 3, steps: [], transitions: [] },
          currentNodeId: null,
          nodes: [],
          events: [],
          canVote: false,
          canRemind: false,
          canWithdraw: false,
          canResubmit: false,
          canRetry: true,
        }),
  )
  await page.route('**/api/rpc/admin/approvals/retry', (route) => {
    attempts++
    denied = true
    return attempts === 1
      ? ok(route, { id: instance.id })
      : route.fulfill({
          status: 403,
          json: { json: { defined: true, code: 'FORBIDDEN', status: 403, message: '无权重试' } },
        })
  })

  await page.goto(`/approvals?id=${instance.id}`)
  const drawer = page.getByRole('dialog', { name: '审批详情' })
  const execute = drawer.getByRole('button', { name: '重试业务执行' })
  const reload = drawer.getByRole('button', { name: '重试', exact: true })
  await expect(drawer.getByText('旧的执行记录')).toBeVisible()
  await execute.click()
  await expect(reload).toBeVisible()
  await expect(drawer.getByText(/旧的执行记录|发布流程/)).toHaveCount(0)
  await expect(execute).toHaveCount(0)
  denied = false
  await reload.click()
  await expect(execute).toBeVisible()
  expect(attempts).toBe(1)
  await execute.click()
  await expect(reload).toBeVisible()
  await expect(execute).toHaveCount(0)
  expect(attempts).toBe(2)
})
