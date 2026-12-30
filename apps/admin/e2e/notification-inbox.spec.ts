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
    let pageThreeAttempts = 0
    const endpoints = ['list', 'listNotices'] as const
    await Promise.all(
      endpoints.map((kind) =>
        page.route(`**/api/rpc/admin/notifications/${kind}`, (route) => {
          const { json: input } = route.request().postDataJSON() as {
            json: { cursor: string | null; pageSize: number }
          }
          const pageNumber = [null, 'second', 'third'].indexOf(input.cursor) + 1
          requests[kind].push(pageNumber)
          if (!isNotice && kind === endpoint && pageNumber === 3) {
            // 503 会自动重试，随后用 500 验证手动重试仍从第三页继续。
            pageThreeAttempts++
            if (pageThreeAttempts === 1) {
              return route.fulfill({ status: 503, body: '暂时不可用' })
            }
            if (pageThreeAttempts === 2) {
              return route.fulfill({ status: 500, body: '加载失败' })
            }
          }

          const date = '2026-11-25T00:00:00Z'
          const items = Array.from({ length: input.pageSize }, (_, index) => {
            const number = (pageNumber - 1) * input.pageSize + index + 1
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
              json: {
                items,
                hasMore: pageNumber < 3,
                nextCursor: [null, 'second', 'third', null][pageNumber],
              },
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
      expect(requestsForTab).toEqual([1, 2, 3, 3])
      await retry.click()
    }
    await expect(item(41)).toBeAttached()
    await scrollNearEnd()
    await expect(item(60)).toBeAttached()
    expect(requestsForTab).toEqual(isNotice ? [1, 2, 3] : [1, 2, 3, 3, 3])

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

test('公告独立筛选未读，阅读后移出未读列表，取消筛选可再次查看', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下验证公告筛选')
  await installMockApi(page)
  const id = '0195b4e2-0000-7000-8000-000000000001'
  const date = '2026-11-25T00:00:00Z'
  let read = false
  await page.route('**/api/rpc/admin/notifications/listNotices', (route) => {
    const { unreadOnly, page, pageSize } = route.request().postDataJSON().json
    const notice = {
      id,
      title: '维护公告',
      noticeType: 'announcement',
      isPinned: false,
      publisherName: null,
      publishedAt: date,
      isRead: read,
      readAt: read ? date : null,
    }
    const items = [
      {
        ...notice,
        id: '0195b4e2-0000-7000-8000-000000000002',
        title: '已读公告',
        isRead: true,
        readAt: date,
      },
      notice,
    ].filter((item) => !unreadOnly || !item.isRead)
    return route.fulfill({
      json: { json: { items, pagination: { page, pageSize, total: items.length, totalPages: 1 } } },
    })
  })
  await page.route('**/api/rpc/admin/notifications/getNotice', (route) =>
    route.fulfill({ json: { json: { content: '维护时间安排' } } }),
  )
  await page.route('**/api/rpc/admin/notifications/markNoticeRead', (route) => {
    read = route.request().postDataJSON().json.noticeId === id
    return route.fulfill({ json: { json: { noticeId: id, readAt: date } } })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '消息中心' }).click()
  const notices = page.getByRole('tab', { name: '系统公告' })
  const filter = page.getByRole('checkbox', { name: '仅看未读' })
  await notices.click()
  await expect(page.getByText('已读公告', { exact: true })).toBeVisible()
  await filter.click()
  await expect(page.getByText('已读公告', { exact: true })).toBeHidden()
  await page.getByRole('tab', { name: '站内消息' }).click()
  await expect(filter).not.toBeChecked()
  await notices.click()
  await expect(filter).toBeChecked()
  await page.getByText('维护公告', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '维护公告' })
  await expect(dialog).toContainText('维护时间安排')
  await expect.poll(() => read).toBe(true)
  await expect(page.getByText('暂无未读公告')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await filter.click()
  await expect(page.getByText('维护公告', { exact: true })).toBeVisible()
})
