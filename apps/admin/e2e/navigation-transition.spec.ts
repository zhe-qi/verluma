import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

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
