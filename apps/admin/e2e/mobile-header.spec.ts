import { existsSync } from 'node:fs'

import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test.use({ viewport: { width: 320, height: 720 }, hasTouch: true })

test('桌面端可通过头像菜单打开 GitHub 仓库', async ({ page, context }) => {
  await page.setViewportSize({ width: 1200, height: 800 })
  await page.addInitScript(() => localStorage.setItem('layout_mode', 'header-nav'))
  await installMockApi(page, 'admin')
  const repository = 'https://github.com/zhe-qi/verluma'
  await context.route(repository, (route) => route.fulfill({ body: 'GitHub' }))
  await page.goto('/')

  const header = page.locator('[data-slot="admin-header"]')
  await header.getByRole('button', { name: '系统超管' }).click()
  const menu = page.getByRole('menu')
  const github = menu.getByRole('menuitem', { name: 'GitHub', exact: true })
  const standaloneItem = menu.locator(
    '[role="separator"] + [role="menuitem"]:has(+ [role="separator"])',
  )
  await expect(github.and(standaloneItem)).toBeVisible()
  const [popup] = await Promise.all([page.waitForEvent('popup'), github.press('Enter')])
  await expect(popup).toHaveURL(repository)
  await expect(github).toBeHidden()
})

test('移动端从顶栏菜单打开搜索、消息、主题、账户和语言操作', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/')

  const header = page.locator('[data-slot="admin-header"]')
  const more = header.getByRole('button', { name: '更多操作' })
  const github = header.getByRole('link', { name: 'GitHub', exact: true })
  const showProposals =
    process.env.VITE_AGENT_WRITES === 'true' &&
    existsSync(new URL('../src/app/modules/proposals.installed.ts', import.meta.url))
  await expect(header.getByRole('button', { name: '切换侧边栏', exact: true })).toBeVisible()
  await expect(header.getByRole('button', { name: '受控操作', exact: true })).toHaveCount(
    showProposals ? 1 : 0,
  )
  await expect(header.getByRole('button')).toHaveCount(showProposals ? 3 : 2)
  await expect(github).toHaveAttribute('href', 'https://github.com/zhe-qi/verluma')
  const githubBox = await github.boundingBox()
  const moreBox = await more.boundingBox()
  expect(githubBox!.x + githubBox!.width).toBeLessThan(moreBox!.x)
  await more.tap()
  await expect(page.getByRole('menuitem', { name: 'GitHub', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menu').locator('[data-slot="avatar"]')).toBeVisible()
  await page.getByRole('menuitem', { name: '快捷指令' }).tap()
  await expect(page.getByRole('dialog', { name: '快捷搜索' })).toBeVisible()
  await page.keyboard.press('Escape')

  await more.tap()
  await page.getByRole('menuitem', { name: '消息中心' }).tap()
  await expect(page.getByRole('tab', { name: '站内消息' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()

  await more.tap()
  await page.getByRole('menuitem', { name: '切换主题' }).tap()
  await page.getByRole('menuitem', { name: '深色模式' }).tap()
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)

  await more.tap()
  await page.getByRole('menuitem', { name: '退出登录' }).tap()
  await expect(page.getByRole('alertdialog', { name: '退出登录' })).toBeVisible()
  await page.getByRole('button', { name: '取消' }).tap()

  await more.tap()
  await page.getByRole('menuitem', { name: '切换语言' }).tap()
  await page.getByRole('menuitem', { name: 'English' }).tap()
  await expect(header.getByRole('button', { name: 'More actions' })).toBeVisible()
})

test('移动端顶栏导航溢出时可横向滚动并打开后面的分组', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.addInitScript(() => localStorage.setItem('layout_mode', 'header-nav'))
  await page.goto('/')

  const nav = page.locator('[data-slot="horizontal-nav"]')
  await expect(nav).toHaveCSS('overflow-x', 'auto')
  expect(await nav.evaluate((element) => element.scrollWidth)).toBeGreaterThan(
    await nav.evaluate((element) => element.clientWidth),
  )

  await nav.evaluate((element) => element.scrollTo({ left: element.scrollWidth }))
  await expect.poll(() => nav.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  await nav.locator('[data-nav-group-id="operations"]').tap()
  await page.getByRole('menuitem', { name: '运行与缓存监控' }).tap()
  await expect(page).toHaveURL(/\/system\/ops-monitor$/)
})
