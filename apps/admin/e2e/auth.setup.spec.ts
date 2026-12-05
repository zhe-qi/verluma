import { expect, test as setup } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

const ADMIN_AUTH_FILE = 'e2e/.auth/admin.json'

setup('使用开发测试超管账号登录并保存 storageState', async ({ page }) => {
  await installMockApi(page, 'admin')

  await page.goto('/sign-in')
  await expect(page.getByText('登录控制台')).toBeVisible()
  await expect(page.getByText('已启用 Cap.js 人机校验保护')).toBeVisible()

  await page.getByRole('button', { name: /^admin\b/ }).click()
  await page.getByRole('button', { name: '登录', exact: true }).click()

  await page.waitForURL('**/')
  await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
  await expect(page.getByRole('button', { name: /@admin$/ })).toBeVisible()

  await page.context().storageState({ path: ADMIN_AUTH_FILE })
})
