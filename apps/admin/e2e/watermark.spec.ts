import { expect, test, type Locator, type Page } from '@playwright/test'

import { installMockApi, mockWatermark } from './fixtures/mock-api'

const WATERMARK = 'body > [data-slot="security-watermark"]'
const BREAKER = 'body > [data-slot="security-watermark-breaker"]'
const ISSUE_URL = '**/api/rpc/admin/watermarks/issue'
const REPORT_URL = '**/api/rpc/admin/watermarks/reportTamper'
const BLIND_TILE = {
  tilePx: 64,
  lightPngDataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4CgAA9wD2pcVpyAAAAABJRU5ErkJggg==',
  darkPngDataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGPgAgAADAALZzornAAAAABJRU5ErkJggg==',
}

declare global {
  interface Window {
    watermarkTest: {
      roots: WeakMap<Element, ShadowRoot>
      images: Map<string, { width: number; height: number; text: string[] }>
    }
  }
}

test.use({ colorScheme: 'light', deviceScaleFactor: 2, timezoneId: 'Asia/Shanghai' })
test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控签发与审计响应验证水印行为')

test.beforeEach(async ({ page }) => {
  await installMockApi(page)
})

async function observeWatermarkPaint(page: Page) {
  // 测试在应用加载前记录绘制结果，同时保留生产环境的 closed Shadow DOM。
  await page.addInitScript(() => {
    const roots = new WeakMap<Element, ShadowRoot>()
    const images = new Map<string, { width: number; height: number; text: string[] }>()
    const labels = new WeakMap<HTMLCanvasElement, string[]>()
    window.watermarkTest = { roots, images }
    const attachShadow = Reflect.get(
      Element.prototype,
      'attachShadow',
    ) as typeof Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      const shadow = attachShadow.call(this, options)
      if (this.getAttribute('data-slot') === 'security-watermark') {
        roots.set(this, shadow)
      }
      return shadow
    }
    const fillText = Reflect.get(
      CanvasRenderingContext2D.prototype,
      'fillText',
    ) as typeof CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, ...position) {
      labels.set(this.canvas, [...(labels.get(this.canvas) ?? []), text])
      fillText.call(this, text, ...position)
    }
    const toDataURL = Reflect.get(
      HTMLCanvasElement.prototype,
      'toDataURL',
    ) as typeof HTMLCanvasElement.prototype.toDataURL
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      const dataUrl = toDataURL.apply(this, args)
      const text = labels.get(this)
      if (text) {
        images.set(dataUrl, { text, width: this.width, height: this.height })
      }
      return dataUrl
    }
  })
}

function readWatermarkPaint(watermark: Locator) {
  return watermark.evaluate((host) => {
    const shadow = window.watermarkTest.roots.get(host)!
    const visible = getComputedStyle(shadow.querySelector('.visible-tile')!)
    const blind = getComputedStyle(shadow.querySelector('.blind-tile')!)
    return {
      mode: shadow.mode,
      mask: window.watermarkTest.images.get(visible.maskImage.slice(5, -2)),
      opacity: visible.opacity,
      maskRepeat: visible.maskRepeat,
      printColorAdjust: visible.printColorAdjust,
      blindImage: blind.backgroundImage,
      blindBlend: blind.mixBlendMode,
    }
  })
}

async function expectViewportCoverage(watermark: Locator, popup: Locator) {
  await expect(popup).toBeVisible()
  await expect(watermark).toHaveCSS('z-index', '60')
  await expect(watermark).toHaveCSS('pointer-events', 'none')
  const [layer, content] = await Promise.all([watermark.boundingBox(), popup.boundingBox()])
  expect(layer).not.toBeNull()
  expect(content).not.toBeNull()
  const viewport = watermark.page().viewportSize()!
  // 抽屉入场时部分边界仍在屏幕外，水印须覆盖所有已进入视口的内容。
  expect(layer!.x).toBeLessThanOrEqual(Math.max(0, content!.x))
  expect(layer!.y).toBeLessThanOrEqual(Math.max(0, content!.y))
  expect(layer!.x + layer!.width).toBeGreaterThanOrEqual(
    Math.min(viewport.width, content!.x + content!.width),
  )
  expect(layer!.y + layer!.height).toBeGreaterThanOrEqual(
    Math.min(viewport.height, content!.y + content!.height),
  )
}

test('签发水印仅绘制追踪码和本地时间，覆盖列表、抽屉和新建弹窗', async ({ page }) => {
  await observeWatermarkPaint(page)
  await page.route('**/api/rpc/admin/dicts/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { page: number; pageSize: number; keyword?: string }
    }
    const name = input.keyword || `分页记录 ${input.page}`
    await route.fulfill({
      json: {
        json: {
          items: [
            {
              id: '0195b4e2-0000-7000-8000-000000000301',
              code: 'record_status',
              name,
              status: 'active',
              description: null,
              isPublic: false,
              sortOrder: 0,
              createdAt: mockWatermark.issuedAt,
              updatedAt: mockWatermark.issuedAt,
            },
          ],
          pagination: {
            page: input.page,
            pageSize: input.pageSize,
            total: input.keyword ? 1 : input.pageSize * 2,
            totalPages: input.keyword ? 1 : 2,
          },
        },
      },
    })
  })
  const issueRequest = page.waitForRequest((request) => request.url().endsWith('/watermarks/issue'))
  await page.goto('/example')
  expect((await issueRequest).postDataJSON()).toEqual({ json: { pagePath: '/example' } })

  const watermark = page.locator(WATERMARK)
  await expect(watermark).toBeVisible()
  expect(await watermark.evaluate((host) => host.shadowRoot)).toBeNull()
  expect(await readWatermarkPaint(watermark)).toMatchObject({
    mode: 'closed',
    mask: {
      text: [mockWatermark.traceCode, '2026-11-25 08:00:00'],
      width: 432,
      height: 296,
    },
  })

  await expect(page.getByRole('row', { name: /分页记录 1/ })).toBeVisible()
  await page.getByRole('button', { name: '第 2 页' }).click()
  await expect(page.getByRole('row', { name: /分页记录 2/ })).toBeVisible()
  await page.getByPlaceholder('按编码或名称搜索...').fill('搜索结果')
  const row = page.getByRole('row', { name: /搜索结果/ })
  await row.getByRole('button', { name: '查看详情' }).click()
  const drawer = page.getByRole('dialog', { name: /记录详情/ })
  await expectViewportCoverage(watermark, drawer)
  await drawer.getByRole('button', { name: '关闭' }).click()
  await expect(drawer).toBeHidden()

  await page.getByTestId('example-create-btn').click()
  const dialog = page.getByRole('dialog', { name: '新建样板记录' })
  await expectViewportCoverage(watermark, dialog)
  await dialog.getByRole('textbox', { name: '名称' }).fill('可编辑记录')
  await expect(dialog.getByRole('textbox', { name: '名称' })).toHaveValue('可编辑记录')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
  expect((await readWatermarkPaint(watermark)).mask?.text[0]).toBe(mockWatermark.traceCode)
})

test('宿主被删除或内联样式隐藏后重建', async ({ page }) => {
  await page.goto('/example')
  const watermark = page.locator(WATERMARK)
  await expect(watermark).toBeVisible()

  const removed = await watermark.elementHandle()
  await removed!.evaluate((host) => host.remove())
  await expect(watermark).toBeVisible()
  expect(await removed!.evaluate((host) => host.isConnected)).toBe(false)

  async function verifyInlineRecovery(property: string, tampered: string, repaired: string) {
    const altered = await watermark.elementHandle()
    await altered!.evaluate(
      (host, [key, cssValue]) => {
        ;(host as HTMLElement).style.setProperty(key, cssValue)
      },
      [property, tampered] as const,
    )
    await expect(watermark).toHaveCSS(property, repaired)
    expect(await altered!.evaluate((host) => host.isConnected)).toBe(false)
  }
  await verifyInlineRecovery('visibility', 'hidden', 'visible')
  await verifyInlineRecovery('opacity', '0', '1')
})

test('持续的外部样式篡改触发熔断与限频上报，恢复后解除', async ({ page }) => {
  const reports: unknown[] = []
  await page.route(REPORT_URL, async (route) => {
    reports.push(route.request().postDataJSON())
    await route.fulfill({ json: { json: { accepted: true, throttled: false } } })
  })
  await page.goto('/example')
  const watermark = page.locator(WATERMARK)
  await expect(watermark).toBeVisible()
  await page.getByRole('button', { name: '查看详情' }).click()
  const drawer = page.getByRole('dialog', { name: /记录详情/ })
  await expectViewportCoverage(watermark, drawer)

  const stylesheet = await page.addStyleTag({
    content: `${WATERMARK} { display: none !important; }`,
  })
  const breaker = page.locator(BREAKER)
  await expect(breaker).toBeVisible()
  await expect(breaker).toContainText('水印完整性检查未通过')
  await expect(breaker).toHaveCSS('backdrop-filter', 'blur(16px)')
  await expect(breaker).toHaveCSS('z-index', '61')
  await expect(breaker).toHaveCSS('pointer-events', 'none')
  await expect
    .poll(() => reports)
    .toEqual([
      {
        json: {
          traceCode: mockWatermark.traceCode,
          pagePath: '/example',
          reason: 'hidden',
          consecutiveCount: 2,
        },
      },
    ])

  const hiddenHost = await watermark.elementHandle()
  await expect.poll(() => hiddenHost!.evaluate((host) => host.isConnected)).toBe(false)
  await expect(breaker).toBeVisible()
  expect(reports).toHaveLength(1)
  await drawer.getByRole('button', { name: '关闭' }).click()
  await expect(drawer).toBeHidden()

  await stylesheet.evaluate((style) => style.remove())
  await expect(watermark).toBeVisible()
  await expect(breaker).toBeVisible()
  await expect(breaker).toBeHidden()
  await page.getByTestId('example-create-btn').click()
  await expect(page.getByRole('dialog', { name: '新建样板记录' })).toBeVisible()
})

test('主题切换选用对应暗水印，打印仍使用有对比度的平铺水印', async ({ page }) => {
  await observeWatermarkPaint(page)
  await page.route(ISSUE_URL, async (route) => {
    await route.fulfill({ json: { json: { ...mockWatermark, blindTile: BLIND_TILE } } })
  })
  await page.goto('/example')
  const watermark = page.locator(WATERMARK)
  await expect(watermark).toBeVisible()

  async function verifyTheme(theme: 'dark' | 'light', label: string) {
    const blend = theme === 'dark' ? 'screen' : 'multiply'
    const image = theme === 'dark' ? BLIND_TILE.darkPngDataUrl : BLIND_TILE.lightPngDataUrl
    await page.getByRole('button', { name: '切换主题' }).click()
    await page.getByRole('menuitem', { name: label }).click()
    await expect(page.locator('html')).toHaveClass(new RegExp(theme))
    await expect(watermark).toHaveCSS('mix-blend-mode', blend)
    await expect
      .poll(() => readWatermarkPaint(watermark))
      .toMatchObject({
        blindImage: `url("${image}")`,
        blindBlend: blend,
        opacity: theme === 'dark' ? '0.18' : '0.15',
      })
    await page.getByTestId('example-create-btn').click()
    const dialog = page.getByRole('dialog', { name: '新建样板记录' })
    await expectViewportCoverage(watermark, dialog)
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden()
  }
  await verifyTheme('dark', '深色模式')
  await verifyTheme('light', '浅色模式')
  await verifyTheme('dark', '深色模式')

  await page.emulateMedia({ media: 'print' })
  await expect(watermark).toBeVisible()
  await expect(watermark).toHaveCSS('position', 'fixed')
  await expect(watermark).toHaveCSS('print-color-adjust', 'exact')
  expect(await readWatermarkPaint(watermark)).toMatchObject({
    opacity: '0.25',
    maskRepeat: 'repeat',
    printColorAdjust: 'exact',
    blindImage: `url("${BLIND_TILE.lightPngDataUrl}")`,
    blindBlend: 'multiply',
    mask: { text: [mockWatermark.traceCode, '2026-11-25 08:00:00'] },
  })
})
