import { expect, test } from '@playwright/test'

import { isPermission } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

for (const [path, name, first, second, tab] of [
  ['/system/audit-logs', '审计日志分类', '操作日志', '登录日志', 'login'],
  ['/system/exports', '任务中心', '导出任务', '导入任务', 'imports'],
] as const) {
  test(`${name}支持方向键循环切换并保留页签焦点`, async ({ page }) => {
    test.skip(
      Boolean(process.env.E2E_BASE_URL) || (tab === 'imports' && !isPermission('import:read')),
    )
    await installMockApi(page)
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: {
          json: { ...ADMIN_PROFILE, permissions: ['audit:read', 'export:read', 'import:read'] },
        },
      }),
    )
    await page.route(/\/api\/rpc\/admin\/(auditLogs\/listLoginLogs|imports\/list)$/, (route) =>
      route.fulfill({
        json: {
          json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } },
        },
      }),
    )
    await page.goto(path)
    const list = page.getByRole('tablist', { name })
    const start = list.getByRole('tab', { name: first })
    const end = list.getByRole('tab', { name: second })
    await start.press('ArrowRight')
    await expect(end).toBeFocused()
    await expect(end).toHaveAttribute('aria-selected', 'true')
    await expect(start).toHaveAttribute('tabindex', '-1')
    await expect(page).toHaveURL(path + '?tab=' + tab)
    await page.keyboard.press('ArrowRight')
    await expect(start).toHaveAttribute('aria-selected', 'true')
    await expect(start).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(end).toHaveAttribute('aria-selected', 'true')
    await expect(end).toBeFocused()
    await page.keyboard.press('Home')
    await expect(start).toHaveAttribute('aria-selected', 'true')
    await expect(start).toBeFocused()
    await page.keyboard.press('End')
    await expect(end).toHaveAttribute('aria-selected', 'true')
    await expect(end).toBeFocused()
  })
}

for (const mode of ['card', 'page'] as const) {
  test(`列表保留每页条数和关键词，翻页后可刷新并从其他标签返回原位置（${mode}）`, async ({
    page,
  }) => {
    await installMockApi(page)
    await page.setViewportSize({ width: 1200, height: 650 })
    await page.addInitScript((value) => localStorage.setItem('layout_table_scroll', value), mode)
    const requests: unknown[] = []
    await page.route('**/api/rpc/admin/params/list', async (route) => {
      const { json: input } = route.request().postDataJSON()
      requests.push(input)
      const items = Array.from({ length: 50 }, (_, index) => ({
        id: String(index),
        key: `sys.site_name_${input.page}_${index}`,
        name: '平台名称',
        value: '示例',
        valueType: 'string',
        description: '系统标题',
        isPublic: true,
        isReadonly: false,
        createdAt: '2026-11-25T00:00:00Z',
        updatedAt: '2026-11-25T00:00:00Z',
      }))
      await route.fulfill({
        json: { json: { items, pagination: { ...input, total: 300, totalPages: 6 } } },
      })
    })
    await page.goto('/system/params?page=2&pageSize=50&keyword=site')
    await expect(page.getByText('sys.site_name_2_0', { exact: true })).toBeVisible()
    expect(requests).toEqual([{ page: 2, pageSize: 50, keyword: 'site' }])
    await page.getByRole('button', { name: '下一页' }).click()
    await expect(page).toHaveURL(/page=3/)
    await page.reload()
    const search = page.getByPlaceholder('搜索参数键或名称...')
    await expect(search).toHaveValue('site')
    await expect(page.getByText('sys.site_name_3_0', { exact: true })).toBeVisible()
    await search.fill('title')
    await search.press('Enter')
    await expect(page).toHaveURL(/keyword=title/)
    await expect(page.getByText('sys.site_name_1_0', { exact: true })).toBeVisible()
    expect(requests.at(-1)).toEqual({ page: 1, pageSize: 50, keyword: 'title' })
    const rows = page.locator(
      mode === 'card' ? '[data-active-route] [data-slot="list-table-rows"]' : 'html',
    )
    await rows.evaluate((node) => {
      node.scrollTop = 540
    })
    await expect.poll(() => rows.evaluate((node) => node.scrollTop)).toBe(540)
    await page.getByRole('link', { name: '审计日志', exact: true }).click()
    await expect(page.getByRole('tab', { name: '操作日志' })).toBeVisible()
    await page.getByRole('tab', { name: /系统参数/ }).click()
    await expect(search).toHaveValue('title')
    await expect.poll(() => rows.evaluate((node) => node.scrollTop)).toBe(540)
  })
}

test('清除搜索和筛选不会删除默认视图，刷新后也不会意外恢复筛选', async ({ page }) => {
  await installMockApi(page)
  await page.addInitScript((id) => {
    localStorage.setItem(
      `admin.saved-views.v1:${id}:users`,
      JSON.stringify({
        views: [{ name: '在用', status: 'active', display: { hiddenColumns: [] } }],
        defaultName: '在用',
      }),
    )
  }, ADMIN_PROFILE.user.id)
  const requests: unknown[] = []
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    requests.push(route.request().postDataJSON().json)
    await route.fulfill({
      json: { json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } } },
    })
  })
  await page.goto('/system/users')
  await page.getByRole('button', { name: '清除搜索和筛选' }).click()
  await expect(page).toHaveURL(/view=all/)
  await expect.poll(() => requests.at(-1)).toEqual({ page: 1, pageSize: 20 })
  await page.reload()
  await expect.poll(() => requests.length).toBe(3)
  expect(requests).toEqual([
    { page: 1, pageSize: 20, status: 'active' },
    { page: 1, pageSize: 20 },
    { page: 1, pageSize: 20 },
  ])
})

test('用户排序是服务端查询条件，切换排序回到首页且保留筛选', async ({ page }) => {
  await installMockApi(page)
  const requests: unknown[] = []
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    requests.push(route.request().postDataJSON().json)
    await route.fallback()
  })
  await page.goto(
    '/system/users?keyword=admin&status=active&page=2&pageSize=10&sortBy=name&sortOrder=asc',
  )
  const identity = page.getByRole('columnheader', { name: /用户 \/ 登录账号/ })
  await expect(identity).toHaveAttribute('aria-sort', 'ascending')
  const expected = {
    page: 2,
    pageSize: 10,
    keyword: 'admin',
    status: 'active',
    sortBy: 'name',
    sortOrder: 'asc',
  }
  await expect.poll(() => requests).toEqual([expected])
  await identity.getByRole('button', { name: '用户 / 登录账号', exact: true }).click()
  await expect(identity).toHaveAttribute('aria-sort', 'descending')
  await expect.poll(() => requests.at(-1)).toEqual({ ...expected, page: 1, sortOrder: 'desc' })
  await expect(page).toHaveURL(/sortOrder=desc/)
  await page.reload()
  await expect(identity).toHaveAttribute('aria-sort', 'descending')
  await page.getByRole('button', { name: '创建时间', exact: true }).click()
  await expect
    .poll(() => requests.at(-1))
    .toEqual({ ...expected, page: 1, sortBy: 'createdAt', sortOrder: 'desc' })
})

test('登录日志直接打开时复用网址筛选，切换到操作日志时清除专属条件', async ({ page }) => {
  await installMockApi(page)
  const requests: string[] = []
  await page.route('**/api/rpc/admin/auditLogs/list*', async (route) => {
    const request = route.request()
    requests.push(new URL(request.url()).pathname.split('/').at(-1)!)
    if (request.url().endsWith('/listLoginLogs')) {
      expect(request.postDataJSON().json).toEqual({
        page: 1,
        pageSize: 20,
        keyword: 'admin',
        eventType: 'login_failed',
        status: 'failed',
      })
      await route.fulfill({
        json: {
          json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } },
        },
      })
      return
    }
    await route.fallback()
  })
  await page.goto(
    '/system/audit-logs?tab=login&eventType=login_failed&loginStatus=failed&keyword=admin',
  )
  await expect(page.getByText('未找到匹配记录')).toBeVisible()
  expect(requests).toEqual(['listLoginLogs'])
  await page.getByRole('tab', { name: '操作日志' }).click()
  await expect(page).toHaveURL(/\/system\/audit-logs$/)
  await expect.poll(() => requests).toEqual(['listLoginLogs', 'list'])
})
