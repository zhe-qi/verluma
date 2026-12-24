import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('直达列表不加载看板，切到看板时图表与统计接口并行加载', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在开发服务器检查页面模块加载顺序')
  await installMockApi(page)
  const modules = new Set<string>()
  page.on('request', (request) => modules.add(new URL(request.url()).pathname))
  const audit = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/dashboard/auditStats', async (route) => {
    await audit.promise
    await route.fallback()
  })

  try {
    await page.goto('/system/params')
    await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
    expect(modules).not.toContain('/src/features/dashboard/index.tsx')
    expect(modules).not.toContain('/src/components/ui/chart.tsx')

    await page.getByRole('tab', { name: /概览看板/ }).click()
    await expect.poll(() => modules.has('/api/rpc/admin/dashboard/auditStats')).toBe(true)
    await expect.poll(() => modules.has('/src/features/dashboard/dashboard-charts.tsx')).toBe(true)
    await expect(page.getByText('异步任务健康度', { exact: true })).toBeVisible()
    // 合并活动需要同一周期的两份快照，不能在审计加载中显示不完整的个人列表。
    await expect(page.getByText('最近关键动态', { exact: true })).toHaveCount(0)
    await expect(page.getByText('管理操作', { exact: true })).toHaveCount(0)
  } finally {
    audit.resolve()
  }
  await expect(page.getByText('登录终端分布', { exact: true })).toBeVisible()
  await expect(page.getByText('最近关键动态', { exact: true })).toBeVisible()
})

test('从卡片滚动列表切回看板时，首帧即可滚动整个页面', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟接口验证布局')
  await installMockApi(page)
  await page.setViewportSize({ width: 1200, height: 720 })
  await page.addInitScript(() => localStorage.setItem('layout_table_scroll', 'card'))
  await page.goto('/')

  const shell = page.locator('[data-slot="admin-shell"]')
  await expect(page.getByText('登录终端分布', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: '系统参数', exact: true }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  await expect(shell).toHaveCSS('overflow-y', 'hidden')

  const overviewTab = page.getByRole('tab', { name: /概览看板/ })
  const firstVisibleOverflow = await overviewTab.evaluate((tab) => {
    const overviewButton = tab as HTMLElement
    const shell = tab.closest('[data-slot="admin-shell"]')!
    const dashboard = shell.querySelector('main[data-layout="auto"]')!
    return new Promise<string>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!dashboard.checkVisibility()) {
          return
        }
        observer.disconnect()
        resolve(getComputedStyle(shell).overflowY)
      })
      observer.observe(shell, { attributes: true, childList: true, subtree: true })
      overviewButton.click()
    })
  })
  expect(firstVisibleOverflow).toBe('visible')

  await page.mouse.move(400, 400)
  await page.mouse.wheel(0, 600)
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
})

test('切页时面包屑和内容依次呈现，并遵循减少动态效果偏好', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在开发服务器延迟页面模块加载')
  await installMockApi(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  const chunk = Promise.withResolvers<void>()
  await page.route(/\/src\/features\/system\/audit-logs\/index\.tsx(?:\?|$)/, async (route) => {
    await chunk.promise
    await route.continue()
  })

  const breadcrumb = page.getByRole('navigation', { name: '面包屑导航' })
  const currentPage = breadcrumb.locator('[aria-current="page"]')
  const content = page.locator('[data-active-route]:visible')
  const visibleRouteContent = content.locator(':scope > :visible')
  const tabs = page.getByRole('tablist', { name: '已打开页面标签' })

  try {
    await page.goto('/system/params')
    await expect(currentPage).toHaveText('系统参数')
    await expect(content.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
    await page.getByRole('link', { name: '审计日志', exact: true }).click()
    await expect(currentPage).toHaveText('审计日志')
    await expect(content.getByRole('status', { name: '正在加载页面' })).toBeVisible()
    await expect(visibleRouteContent).toHaveCSS('animation-name', 'none')
    await expect(currentPage).toHaveCSS('animation-name', 'breadcrumb-page-enter')
  } finally {
    chunk.resolve()
  }

  await expect(content.getByRole('tab', { name: '操作日志' })).toBeVisible()
  await expect(visibleRouteContent).toHaveCSS('animation-name', 'route-content-enter')

  await tabs.getByRole('tab', { name: /系统参数/ }).click()
  await expect(currentPage).toHaveText('系统参数')
  await expect(visibleRouteContent).toHaveCSS('animation-name', 'route-content-enter')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await tabs.getByRole('tab', { name: /审计日志/ }).click()
  await expect(currentPage).toHaveText('审计日志')
  await expect(currentPage).toHaveCSS('animation-name', 'none')
  await expect(visibleRouteContent).toHaveCSS('animation-name', 'none')
})

test('个人概览未返回时，先展示可见范围内的统计', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟接口控制返回顺序')
  await installMockApi(page)
  const overview = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/dashboard/overview', async (route) => {
    await overview.promise
    await route.fallback()
  })
  try {
    await page.goto('/')
    await expect(page.getByText('活跃用户', { exact: true })).toBeVisible()
    await expect(page.getByText('登录终端分布', { exact: true })).toBeVisible()
  } finally {
    overview.resolve()
  }
})

for (const [path, procedure] of [
  ['users', 'users/list'],
  ['roles', 'roles/list'],
  ['params', 'params/list'],
  ['dicts', 'dicts/list'],
  ['notices', 'notices/list'],
  ['audit-logs', 'auditLogs/list'],
  ['webhooks', 'ops/listWebhookEvents'],
  ['departments', 'departments/list'],
] as const) {
  test(`直达 ${path} 时只按网址筛选请求一次首屏`, async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟接口核对首屏请求')
    await installMockApi(page)
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: {
          json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'notice:read'] },
        },
      }),
    )
    if (path === 'users') {
      await page.addInitScript((id) => {
        localStorage.setItem(
          `admin.saved-views.v1:${id}:users`,
          JSON.stringify({
            views: [{ name: '在用', status: 'active', display: { hiddenColumns: [] } }],
            defaultName: '在用',
          }),
        )
      }, ADMIN_PROFILE.user.id)
    }
    const inputs: unknown[] = []
    if (path === 'departments') {
      await page.route('**/api/rpc/admin/departments/listLevel', (route) => {
        inputs.push('listLevel')
        return route.fallback()
      })
    }
    await page.route(`**/api/rpc/admin/${procedure}`, async (route) => {
      inputs.push(route.request().postDataJSON().json)
      await route.fulfill({
        json: {
          json:
            path === 'departments'
              ? { items: [], nextCursor: null }
              : { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } },
        },
      })
    })
    const search: Record<string, string> =
      path === 'users' ? { status: 'disabled' } : { keyword: 'site' }
    await page.goto(`/system/${path}?${new URLSearchParams(search)}`)
    await expect(page.getByText('未找到匹配记录', { exact: true })).toBeVisible()
    expect(inputs).toEqual([
      path === 'departments'
        ? { keyword: 'site', limit: 50 }
        : { page: 1, pageSize: 20, ...search },
    ])
  })
}
