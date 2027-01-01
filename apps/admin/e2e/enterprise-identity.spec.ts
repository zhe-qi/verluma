import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('企业身份映射在标签关闭和刷新时保护未保存的草稿', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅使用模拟的企业连接器')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
      },
    }),
  )
  const connector = {
    id: '0195b4e2-0000-7000-8000-000000000111',
    platform: 'dingtalk',
    appId: 'demo-app',
    enterpriseId: 'demo-org',
    lastState: null,
    lastSuccessAt: null,
    reason: null,
    mapping: null,
  }
  await page.route('**/api/rpc/admin/enterpriseIdentity/status', (route) =>
    route.fulfill({
      json: { json: { configured: true, applications: [], connectors: [connector] } },
    }),
  )
  await page.goto('/system/enterprise-identity')
  await page.getByRole('tab', { name: '连接设置', exact: true }).click()
  await page.getByRole('button', { name: '高级 JSON' }).click()
  const editor = page.getByLabel('映射 JSON')
  const draft = '{"roots":["8"]}'
  await editor.fill(draft)
  const close = page.getByRole('button', { name: '关闭企业身份标签' })
  await close.click()
  await page.getByRole('button', { name: '继续编辑' }).click()
  await expect(editor).toHaveValue(draft)
  const dialog = page.waitForEvent('dialog', { timeout: 5000 })
  const refresh = page.getByRole('button', { name: '刷新当前标签页' }).click()
  const prompt = await dialog
  await prompt.dismiss()
  await refresh
  expect(prompt.type()).toBe('beforeunload')
  await expect(editor).toHaveValue(draft)
  await close.click()
  await page.getByRole('button', { name: '放弃修改' }).click()
  await expect(close).toHaveCount(0)
  await expect(page).not.toHaveURL(/enterprise-identity/)
})
