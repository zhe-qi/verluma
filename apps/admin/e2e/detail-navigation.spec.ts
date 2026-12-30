import { existsSync } from 'node:fs'

import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('审计详情支持连续浏览、分享、恢复焦点与窄屏阅读', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟审计数据')
  const duplicateTransitions: string[] = []
  page.on('console', (message) => {
    const text = message.text()
    if (
      text.includes('<ViewTransition name=') &&
      text.includes('audit-log-') &&
      text.includes('same name')
    ) {
      duplicateTransitions.push(text)
    }
  })
  await installMockApi(page, 'admin')
  const items = [1, 2].map((n) => ({
    id: `0195b4e2-0000-7000-8000-00000000060${n}`,
    traceId: `trace-${n}`,
    action: 'dict.create',
    actorId: null,
    actorName: '管理员',
    departmentId: null,
    resourceType: 'dict_type',
    resourceId: '0195b4e2-0000-7000-8000-000000000301',
    ipAddress: '127.0.0.1',
    userAgent: 'Playwright',
    createdAt: '2026-11-25T00:00:00Z',
  }))
  await page.route('**/api/rpc/admin/auditLogs/list', (route) =>
    route.fulfill({
      json: { json: { items, pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 } } },
    }),
  )
  await page.route('**/api/rpc/admin/auditLogs/getById', (route) => {
    const {
      json: { id },
    } = route.request().postDataJSON() as { json: { id: string } }
    const item = items.find((entry) => entry.id === id)
    return route.fulfill({
      json: {
        json: {
          ...item,
          beforeSnapshot: { status: 'disabled' },
          afterSnapshot: { status: 'active' },
        },
      },
    })
  })
  await page.goto('/system/audit-logs?keyword=private')
  const buttons = page.getByRole('button', { name: '查看 Diff' })
  await buttons.first().click()
  const dialog = page.getByRole('dialog', { name: '审计变更快照 Diff' })
  const next = dialog.getByRole('button', { name: '下一条' })
  await expect(dialog.getByRole('button', { name: '上一条' })).toBeDisabled()
  await expect(dialog.getByText('变更前（Before）')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByText('trace-2')).toBeVisible()
  await expect(next).toBeDisabled()
  await page.keyboard.press('ArrowLeft')
  await expect(dialog.getByText('trace-1')).toBeVisible()
  await next.click()
  await expect(dialog.getByText('trace-2')).toBeVisible()
  await expect(dialog.getByText('变更后（After）')).toBeVisible()
  await dialog.locator('pre').first().press('ArrowLeft')
  await expect(dialog.getByText('trace-2')).toBeVisible()
  await page.evaluate(() => {
    let copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          copied = value
        },
        readText: async () => copied,
      },
    })
  })
  await dialog.getByRole('button', { name: '复制详情链接' }).click()
  const link = new URL('/system/audit-logs?detailId=' + items[1]?.id, page.url()).href
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(link)
  await page.keyboard.press('Escape')
  await expect(buttons.last()).toBeFocused()
  await expect(page).toHaveURL(/audit-logs\?keyword=private$/)
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(link)
  await expect(dialog.getByText('trace-2')).toBeVisible()
  await expect(dialog.getByText('变更后（After）')).toBeVisible()

  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  expect(duplicateTransitions).toEqual([])
})

for (const kind of ['notices', 'webhooks'] as const) {
  test(`${kind} 详情切换同步地址，刷新保留当前记录`, async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟分页和详情数据')
    test.skip(
      kind === 'webhooks' &&
        !existsSync(new URL('../src/app/modules/ops.installed.ts', import.meta.url)),
      '未安装运维模块',
    )
    await installMockApi(page, 'admin')
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: { json: { ...ADMIN_PROFILE, permissions: ['notice:read', 'ops:read'] } },
      }),
    )
    const notice = kind === 'notices'
    const createdAt = ADMIN_PROFILE.user.createdAt
    const items = [1, 2].map((n) => {
      const id = `0195b4e2-0000-7000-8000-00000000070${n}`
      return notice
        ? {
            id,
            title: `公告-${n}`,
            content: `正文-${n}`,
            status: 'draft',
            noticeType: 'announcement',
            targetScope: 'all',
            targetDepartmentIds: [],
            targetRoleIds: [],
            isPinned: false,
            publishedAt: null,
            revokedAt: null,
            publisherId: null,
            publisherName: null,
            readCount: 0,
            createdAt,
            updatedAt: createdAt,
          }
        : {
            id,
            provider: 'github',
            merchantAccount: 'demo',
            eventId: `event-${n}`,
            status: 'processed',
            attempts: 1,
            lastError: null,
            receivedAt: createdAt,
            processedAt: createdAt,
            payload: { n },
          }
    })
    const list = notice ? 'notices/list' : 'ops/listWebhookEvents'
    const detail = notice ? 'notices/getById' : 'ops/getWebhookEventById'
    await page.route('**/api/rpc/admin/' + list, (route) =>
      route.fulfill({
        json: { json: { items, pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 } } },
      }),
    )
    await page.route('**/api/rpc/admin/' + detail, (route) =>
      route.fulfill({
        json: { json: items.find((item) => item.id === route.request().postDataJSON().json.id) },
      }),
    )
    await page.goto('/system/' + kind)
    await page
      .getByRole('button', { name: notice ? '查看' : '查看详情', exact: true })
      .first()
      .click()
    const dialog = page.getByRole('dialog', { name: notice ? '公告详情' : 'Webhook 事件详情' })
    await dialog.getByRole('button', { name: '下一条' }).click()
    await expect(dialog).toContainText(notice ? '正文-2' : 'event-2')
    await expect(page).toHaveURL(/detailId=.*702/)
    await page.reload()
    await expect(dialog).toContainText(notice ? '正文-2' : 'event-2')
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(new RegExp('/system/' + kind + '$'))
  })
}
