import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const pages = [{ path: '/system/resources', slice: 'resources' }]

for (const { path, slice } of pages) {
  test(`${slice} 在申请预签名前拒绝空文件`, async ({ page }) => {
    test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟会话核对上传请求')
    await installMockApi(page)
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: {
          json: {
            ...ADMIN_PROFILE,
            permissions: [...ADMIN_PROFILE.permissions, 'resource:read', 'resource:write'],
          },
        },
      }),
    )
    const presignRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().endsWith('/presignUpload')) {
        presignRequests.push(request.url())
      }
    })
    await page.route(`**/api/rpc/admin/${slice}/list`, (route) =>
      route.fulfill({
        json: {
          json: { items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } },
        },
      }),
    )
    await page.goto(path)
    await page.locator('input[type=file]').setInputFiles({
      name: 'empty.csv',
      mimeType: 'text/csv',
      buffer: Buffer.alloc(0),
    })
    await expect(page.getByText('所选文件为空，请选择有内容的文件。')).toBeVisible()
    expect(presignRequests).toEqual([])
  })
}
