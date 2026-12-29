import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const pages = [{ path: '/system/resources', slice: 'resources' }]

for (const { path, slice } of pages) {
  test.beforeEach(async ({ page }) => {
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
  })

  test(`${slice} 仅允许在资源列表删除普通文件`, async ({ page }) => {
    const file = { mimeType: 'text/csv', sizeBytes: 24, status: 'uploaded', visibility: 'private' }
    const items = [
      { ...file, id: '1', originalName: '普通.csv', managedByModule: false },
      { ...file, id: '2', originalName: '导出.csv', managedByModule: true },
    ]
    await page.route(`**/api/rpc/admin/${slice}/list`, (route) =>
      route.fulfill({
        json: { json: { items, pagination: { page: 1, pageSize: 10, total: 2, totalPages: 1 } } },
      }),
    )
    await page.goto(path)
    const report = page.getByRole('row').filter({ hasText: '导出.csv' })
    const remove = report.getByRole('button', { name: '删除' })
    await expect(remove).toBeDisabled()
    await remove.hover({ force: true })
    await expect(page.getByText('此文件由所属业务管理，无法在这里删除')).toBeVisible()
    const ordinary = page.getByRole('row').filter({ hasText: '普通.csv' })
    await ordinary.getByRole('button', { name: '删除' }).click()
    await expect(page.getByRole('alertdialog')).toContainText('普通.csv')
  })

  test(`${slice} 中断未完成的直传不会确认，重选后只确认新文件`, async ({ page }) => {
    let attempts = 0
    const confirmations: string[] = []
    const pending = Promise.withResolvers<void>()
    await page.route('**/api/rpc/admin/resources/list', (route) =>
      route.fulfill({
        json: {
          json: { items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } },
        },
      }),
    )
    await page.route('**/api/rpc/admin/resources/presignUpload', (route) =>
      route.fulfill({
        json: {
          json: {
            method: 'PUT',
            headers: {},
            uploadUrl: new URL('/resource-upload', route.request().url()).href,
            resourceId: String(attempts + 1),
          },
        },
      }),
    )
    await page.route('**/resource-upload', async (route) => {
      if (++attempts === 1) {
        await pending.promise
      }
      return route.fulfill({ status: 200 })
    })
    await page.route('**/api/rpc/admin/resources/confirmUpload', (route) => {
      confirmations.push(route.request().postDataJSON().json.id)
      return route.fulfill({ json: { json: {} } })
    })
    await page.goto(path)
    const choose = () =>
      page.locator('input[type=file]').setInputFiles({
        name: 'example.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('example'),
      })
    try {
      await choose()
      await expect.poll(() => attempts).toBe(1)
      await page.getByRole('button', { name: '取消上传' }).click({ timeout: 3000 })
      await expect(page.locator('input[type=file]')).toBeEnabled()
      pending.resolve()
      await choose()
      await expect.poll(() => confirmations).toEqual(['2'])
    } finally {
      pending.resolve()
    }
  })

  test(`${slice} 在申请预签名前拒绝空文件`, async ({ page }) => {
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
