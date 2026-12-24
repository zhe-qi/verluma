import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test.use({ viewport: { width: 320, height: 720 }, hasTouch: true })

test('手机概览首屏可切换周期，关键动态随页面滚动', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的四项指标和含公告的动态验证手机排版')
  await installMockApi(page, 'admin')
  await page.goto('/')

  const picker = page.getByRole('group', { name: '统计周期' })
  const trend = page.locator('[data-slot="card"]').filter({
    has: page.getByText('数据范围内操作趋势', { exact: true }),
  })
  const week = page.getByRole('button', { name: '近 7 天' })
  await expect(week).toBeVisible()
  await expect(trend).toBeVisible()
  await expect(trend.getByRole('group', { name: '统计周期' })).toHaveCount(0)
  const initial = await picker.boundingBox()
  const card = await trend.boundingBox()
  expect(initial!.x + initial!.width).toBeLessThanOrEqual(card!.x + card!.width)
  expect(initial!.y + initial!.height).toBeLessThanOrEqual(card!.y)
  await expect(page.locator('.dashboard-range-glass')).toBeHidden()
  await expect(week).toBeInViewport({ ratio: 1 })
  expect((await week.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  const activeUsers = page.locator('[data-slot="card"]').filter({
    has: page.getByText('活跃用户', { exact: true }),
  })
  const operations = page.locator('[data-slot="card"]').filter({
    has: page.getByText('管理操作', { exact: true }),
  })
  expect((await activeUsers.boundingBox())!.y).toBe((await operations.boundingBox())!.y)
  await expect(page.getByText('数据范围内操作趋势', { exact: true })).toBeInViewport()
  const main = page.locator('main').last()
  expect(await main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)

  const tabs = page.locator('[data-slot="tab-bar"]')
  const tabsBox = await tabs.boundingBox()
  const nearTop = tabsBox!.y + tabsBox!.height + 16
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), initial!.y - nearTop)
  await expect.poll(async () => Math.abs((await picker.boundingBox())!.y - nearTop)).toBeLessThan(1)
  await expect(page.locator('.dashboard-range-glass')).toBeHidden()
  await week.tap()
  await expect(week).toHaveAttribute('aria-pressed', 'true')

  const feed = page.locator('[data-slot="card"]').filter({ hasText: '最近关键动态' })
  const item = feed.getByRole('listitem').first()
  await item.scrollIntoViewIfNeeded()
  await expect(week).toBeInViewport({ ratio: 1 })
  const glass = page.locator('.dashboard-range-glass')
  await expect(glass).toBeVisible()
  const glassBox = await glass.boundingBox()
  expect(glassBox!.y).toBeCloseTo(tabsBox!.y + tabsBox!.height)
  expect(glassBox!.height).toBeLessThanOrEqual(32)
  expect(glassBox!.x).toBeCloseTo(tabsBox!.x)
  expect(glassBox!.width).toBeCloseTo(tabsBox!.width)
  await expect(glass).toHaveCSS('backdrop-filter', /blur\(/)
  const month = page.getByRole('button', { name: '近 30 天' })
  await month.tap()
  await expect(month).toHaveAttribute('aria-pressed', 'true')
  await expect(item).toBeInViewport()
  await expect(item.getByText('发布字典')).toBeVisible()
  const notice = feed.getByRole('listitem').filter({ hasText: '本周例行数据库维护窗口预告' })
  const title = await notice.getByText(/^公告发布：/).boundingBox()
  const warning = await notice.getByText('警告', { exact: true }).boundingBox()
  const time = await notice.locator('time').boundingBox()
  expect(warning!.x).toBeCloseTo(title!.x)
  expect(warning!.y).toBeGreaterThanOrEqual(title!.y + title!.height)
  expect(Math.abs(warning!.y - time!.y)).toBeLessThan(2)
  expect(
    await feed
      .getByRole('list')
      .evaluate((list) => getComputedStyle(list.parentElement!).overflowY),
  ).toBe('visible')

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await expect(glass).toBeHidden()
  await expect(month).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await picker.boundingBox())!.y).toBeCloseTo(initial!.y)
})
