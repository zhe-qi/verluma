import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('用户列表显示站内头像，读取被拒时回退到名字首字', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟头像响应验证回退')
  await installMockApi(page, 'admin')
  const items = ['林一', '周二'].map((name, index) => {
    const id = crypto.randomUUID()
    return {
      ...ADMIN_PROFILE.user,
      id,
      name,
      username: 'example' + index,
      avatarUrl: '/api/avatars/' + id + '/' + crypto.randomUUID(),
      departmentId: null,
      isSuperAdmin: false,
      mustChangePassword: false,
      roleIds: [],
      departmentIds: [],
      memberships: [],
      roleBindings: [],
      roleCodes: [],
    }
  })
  await page.route('**/api/rpc/admin/users/list', (route) =>
    route.fulfill({
      json: { json: { items, pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 } } },
    }),
  )
  await page.route('**/api/avatars/**', (route) =>
    route.request().url().endsWith(items[0]!.avatarUrl)
      ? route.fulfill({
          contentType: 'image/webp',
          body: Buffer.from(
            'UklGRiQAAABXRUJQVlA4TBgAAAAv/8A/AAfQ//73v/8BAEX6/58i+p/6338=',
            'base64',
          ),
        })
      : route.fulfill({ status: 404 }),
  )
  await page.goto('/system/users')
  await expect(page.locator('img[src="' + items[0]!.avatarUrl + '"]')).toBeVisible()
  await expect(page.getByText('周', { exact: true })).toBeVisible()
})
