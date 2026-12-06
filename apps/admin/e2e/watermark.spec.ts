import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const WATERMARK = '[data-slot="example-watermark"]'

test.skip(Boolean(process.env.E2E_BASE_URL), '使用测试账号验证水印与列表请求顺序')

test('内部用户 ID 水印挂载后才加载样板列表', async ({ page }) => {
  await installMockApi(page)
  await page.addInitScript(() => {
    const fillText = Reflect.get(
      CanvasRenderingContext2D.prototype,
      'fillText',
    ) as typeof CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, ...position) {
      document.documentElement.dataset.lastCanvasText = text
      fillText.call(this, text, ...position)
    }
  })

  await page.route('**/api/rpc/admin/dicts/list', async (route) => {
    const tile = page.locator(WATERMARK).locator('div[style*="background-image"]')
    expect(await tile.count()).toBe(1)
    await expect(page.locator('html')).toHaveAttribute(
      'data-last-canvas-text',
      ADMIN_PROFILE.user.id,
    )
    await route.fallback()
  })
  const listResponse = page.waitForResponse('**/api/rpc/admin/dicts/list')
  await page.goto('/example')
  await listResponse
  await expect(page.getByTestId('example-create-btn')).toBeVisible()
  await expect(page.locator(WATERMARK)).toHaveCSS('pointer-events', 'none')
})
