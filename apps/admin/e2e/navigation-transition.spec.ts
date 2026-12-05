import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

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
  const tabs = page.getByRole('tablist', { name: '已打开页面标签' })

  try {
    await page.goto('/system/params')
    await expect(currentPage).toHaveText('系统参数')
    await expect(content.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
    await page.getByRole('link', { name: '审计日志', exact: true }).click()
    await expect(currentPage).toHaveText('审计日志')
    await expect(content.getByRole('status', { name: '正在加载页面' })).toBeVisible()
    await expect(content).toHaveCSS('animation-name', 'none')
    await expect(currentPage).toHaveCSS('animation-name', 'breadcrumb-page-enter')
  } finally {
    chunk.resolve()
  }

  await expect(content.getByRole('tab', { name: '操作日志' })).toBeVisible()
  await expect(content).toHaveCSS('animation-name', 'route-content-enter')

  await tabs.getByRole('tab', { name: /系统参数/ }).click()
  await expect(currentPage).toHaveText('系统参数')
  await expect(content).toHaveCSS('animation-name', 'route-content-enter')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await tabs.getByRole('tab', { name: /审计日志/ }).click()
  await expect(currentPage).toHaveText('审计日志')
  await expect(currentPage).toHaveCSS('animation-name', 'none')
  await expect(content).toHaveCSS('animation-name', 'none')
})
