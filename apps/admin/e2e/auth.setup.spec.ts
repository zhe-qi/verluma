import { expect, test as setup } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

const ADMIN_AUTH_FILE = 'e2e/.auth/admin.json'

setup('使用开发测试超管账号登录并保存 storageState', async ({ page }) => {
  await installMockApi(page, 'admin')

  await page.goto('/sign-in')
  const signIn = page.getByRole('heading', { name: '登录控制台' })
  await expect(signIn).toBeVisible()
  await expect(page.getByText('已启用 Cap.js 人机校验保护')).toBeVisible()

  await page.getByRole('button', { name: /^admin\b/ }).click()
  await page.getByRole('button', { name: '登录', exact: true }).click()

  await page.waitForURL(/\/(ai-agent|dashboard)$/)
  // 冷启动时路由先更新地址，首页模块就绪后才卸载登录页。
  await expect(signIn).toBeHidden({ timeout: 15_000 })
  if (new URL(page.url()).pathname === '/ai-agent') {
    await expect(page.locator('[data-ai-mode="home"]')).toBeVisible()
  } else {
    await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
  }
  await expect(page.getByRole('button', { name: /@admin$/ })).toBeVisible()

  await page.context().storageState({ path: ADMIN_AUTH_FILE })
})
