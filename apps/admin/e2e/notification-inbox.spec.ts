import { expect, test } from '@playwright/test'

import { adminContract } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

for (const [endpoint, label] of [
  ['list', '站内消息'],
  ['listNotices', '系统公告'],
] as const) {
  test(`${label}滚动时自动翻页并仅挂载附近的条目`, async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下验证消息中心分页')
    const isNotice = endpoint === 'listNotices'
    if (isNotice) {
      await page.setViewportSize({ width: 320, height: 720 })
    }
    await installMockApi(page)
    await page.route('**/api/rpc/admin/notifications/unreadSummary', (route) =>
      route.fulfill({
        json: { json: { totalUnreadCount: 0, personalUnreadCount: 0, noticeUnreadCount: 0 } },
      }),
    )

    const requests = { list: [] as number[], listNotices: [] as number[] }
    const requestsForTab = requests[endpoint]
    let failed = false
    const endpoints = ['list', 'listNotices'] as const
    await Promise.all(
      endpoints.map((kind) =>
        page.route(`**/api/rpc/admin/notifications/${kind}`, (route) => {
          const { json: input } = route.request().postDataJSON() as {
            json: { page: number; pageSize: number }
          }
          requests[kind].push(input.page)
          if (!isNotice && kind === endpoint && input.page === 3 && !failed) {
            failed = true
            return route.fulfill({
              status: 503,
              json: { json: { code: 'SERVICE_UNAVAILABLE', status: 503, message: '暂时不可用' } },
            })
          }

          const date = '2026-11-25T00:00:00Z'
          const items = Array.from({ length: input.pageSize }, (_, index) => {
            const number = (input.page - 1) * input.pageSize + index + 1
            const item = {
              id: `0195b4e2-0000-7000-8000-${String(number).padStart(12, '0')}`,
              title: `${kind === 'list' ? '站内消息' : '系统公告'} ${number}`,
              readAt: date,
            }
            return kind === 'list'
              ? {
                  ...item,
                  content: number % 2 ? '一行正文' : '较长的消息正文。'.repeat(16),
                  recipientId: ADMIN_PROFILE.id,
                  category: 'system',
                  createdAt: date,
                  actionUrl: null,
                  meta: null,
                }
              : {
                  ...item,
                  noticeType: 'announcement',
                  isPinned: false,
                  publishedAt: date,
                  publisherName: null,
                  isRead: true,
                }
          })
          return route.fulfill({
            json: {
              json: { items, pagination: { ...input, total: 60, totalPages: 3 } },
            },
          })
        }),
      ),
    )

    await page.goto('/')
    const trigger = page.getByRole('button', { name: isNotice ? '更多操作' : '消息中心' })
    await expect(trigger).toBeVisible()
    expect(requests).toEqual({ list: [], listNotices: [] })
    await trigger.click()
    if (isNotice) {
      await page.getByRole('menuitem', { name: '消息中心' }).click()
    }
    await expect(page.getByText('站内消息 1', { exact: true })).toBeVisible()
    const tabList = page
      .getByRole('tablist')
      .filter({ has: page.getByRole('tab', { name: /站内消息/ }) })
    await expect(tabList.getByRole('tab')).toHaveText([
      /^站内消息/,
      /^系统公告/,
      ...(Object.hasOwn(adminContract, 'approvals') ? [/^审批通知/] : []),
    ])
    expect(requests.listNotices).toEqual([])
    if (isNotice) {
      await page.getByRole('tab', { name: '系统公告' }).click()
    }

    const item = (number: number) => page.getByText(`${label} ${number}`, { exact: true })
    await expect(item(1)).toBeVisible()
    await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0)
    await expect(item(20)).not.toBeAttached()
    expect(requestsForTab).toEqual([1])

    const scroll = page.locator('[data-slot="inbox-scroll"]')
    const scrollNearEnd = () =>
      scroll.evaluate((element) => {
        element.scrollTop = element.scrollHeight - element.clientHeight - 24
      })
    await scrollNearEnd()
    await expect.poll(() => requestsForTab).toEqual([1, 2])
    await expect(item(21)).toBeAttached()
    await expect(item(1)).not.toBeAttached()

    await scrollNearEnd()
    if (!isNotice) {
      const retry = scroll.getByRole('button', { name: '重试' })
      await expect(retry).toBeVisible()
      expect(requestsForTab).toEqual([1, 2, 3])
      await retry.click()
    }
    await expect(item(41)).toBeAttached()
    await scrollNearEnd()
    await expect(item(60)).toBeAttached()
    expect(requestsForTab).toEqual(isNotice ? [1, 2, 3] : [1, 2, 3, 3])

    if (isNotice) {
      await page.route('**/api/rpc/admin/notifications/getNotice', (route) =>
        route.fulfill({ json: { json: { content: '第六十条公告正文' } } }),
      )
      await item(60).click()
      await expect(page.getByRole('dialog', { name: '系统公告 60' })).toContainText(
        '第六十条公告正文',
      )
    }
  })
}
