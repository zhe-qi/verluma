import { expect, test, type Page } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

async function openSettingsByShortcut(page: Page) {
  await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
  await page.keyboard.press('Control+,')
}

test('开启标签页缓存后刷新恢复标签，关闭后刷新清除缓存', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/system/users')

  const tabList = page.getByRole('tablist', { name: '已打开页面标签' })
  const usersTab = tabList.getByRole('tab', { name: '用户管理' })
  const paramsTab = tabList.getByRole('tab', { name: '系统参数' })
  const sidebar = page.locator('[data-slot="sidebar"]').first()
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const cacheSwitch = dialog.getByRole('switch', { name: '标签页缓存' })

  async function openLayoutSettings() {
    await page.locator('[data-sidebar="footer"]').getByRole('button').click()
    await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
    await dialog
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '布局与密度' })
      .click()
  }

  await sidebar.getByRole('link', { name: '系统参数' }).click()
  await expect(paramsTab).toHaveAttribute('aria-selected', 'true')
  await expect(usersTab).toBeVisible()
  await page.reload()
  await expect(paramsTab).toHaveAttribute('aria-selected', 'true')
  await expect(usersTab).toHaveCount(0)

  await sidebar.getByRole('link', { name: '用户管理' }).click()
  await expect(usersTab).toHaveAttribute('aria-selected', 'true')
  await expect(paramsTab).toBeVisible()
  await openLayoutSettings()
  await expect(cacheSwitch).not.toBeChecked()
  await cacheSwitch.click()
  await expect(cacheSwitch).toBeChecked()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()

  await page.reload()
  await expect(usersTab).toHaveAttribute('aria-selected', 'true')
  await expect(paramsTab).toBeVisible()
  await paramsTab.click()
  await expect(page).toHaveURL(/\/system\/params$/)
  await page.getByRole('button', { name: '关闭用户管理标签' }).click()
  await page.reload()
  await expect(paramsTab).toHaveAttribute('aria-selected', 'true')
  await expect(usersTab).toHaveCount(0)

  await sidebar.getByRole('link', { name: '用户管理' }).click()
  await expect(usersTab).toHaveAttribute('aria-selected', 'true')
  await openLayoutSettings()
  await expect(cacheSwitch).toBeChecked()
  await cacheSwitch.click()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(paramsTab).toBeVisible()
  await page.reload()
  await expect(usersTab).toHaveAttribute('aria-selected', 'true')
  await expect(paramsTab).toHaveCount(0)
})

test('网页全屏可从布局设置切换并跟随浏览器退出，保留当前导航布局', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/settings?section=layout')
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const enter = dialog.getByRole('button', { name: '进入全屏', exact: true })
  const exit = dialog.getByRole('button', { name: '退出全屏', exact: true })
  const shell = page.locator('[data-slot="admin-shell"]')
  const layout = await shell.getAttribute('data-layout-mode')
  await enter.click()
  await expect(exit).toBeEnabled()
  expect(await page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(
    true,
  )
  await exit.click()
  await expect(enter).toBeEnabled()
  expect(await page.evaluate(() => document.fullscreenElement === null)).toBe(true)
  await enter.click()
  await expect(exit).toBeEnabled()
  await page.evaluate(() => document.exitFullscreen())
  await expect(enter).toBeEnabled()
  expect(await shell.getAttribute('data-layout-mode')).toBe(layout)
})

test('隐藏内容全屏选项并恢复此前使用的导航布局', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.addInitScript(() => {
    localStorage.setItem('layout_mode', 'full-content')
    localStorage.setItem('layout_last_non_full_mode', 'header-nav')
  })
  await page.goto('/settings?section=layout')

  const layoutModes = page.getByRole('radiogroup', { name: '布局模式' })
  await expect(layoutModes.getByRole('radio')).toHaveCount(6)
  await expect(layoutModes.getByRole('radio', { name: '内容全屏' })).toHaveCount(0)
  await expect(page.locator('[data-slot="admin-shell"]')).toHaveAttribute(
    'data-layout-mode',
    'header-nav',
  )
})

test('账号入口、快捷键与 /settings 深链均可打开磨砂玻璃设置弹窗，并支持分类切换、历史前后退和搜索', async ({
  page,
}) => {
  await installMockApi(page, 'admin')
  await page.goto('/system/users')

  // 1) 从账号菜单打开设置，在当前业务页上显示磨砂玻璃弹窗
  await expect(page.getByRole('button', { name: '偏好设置', exact: true })).toHaveCount(0)
  await page.locator('[data-sidebar="footer"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect(dialog).toBeVisible()
  await expect(page).toHaveURL(/\/system\/users$/)
  await expect(dialog).toHaveAttribute('data-slot', 'settings-glass-window')

  const categories = dialog.getByRole('navigation', { name: '设置分类' })
  const search = dialog.getByRole('textbox', { name: '搜索设置' })
  const backButton = dialog.getByRole('button', { name: '上一分组' })
  const forwardButton = dialog.getByRole('button', { name: '下一分组' })

  await expect(dialog.getByRole('heading', { name: '界面外观', level: 2 })).toBeVisible()
  await expect(backButton).toBeDisabled()
  await expect(forwardButton).toBeDisabled()

  // 2) 切换分类并验证历史前后退
  await categories.getByRole('button', { name: '角色与权限' }).click()
  await expect(dialog.getByRole('heading', { name: '角色与权限', level: 2 })).toBeVisible()
  await expect(dialog.getByText('所属部门', { exact: true })).toBeVisible()
  await expect(backButton).toBeEnabled()

  await backButton.click()
  await expect(dialog.getByRole('heading', { name: '界面外观', level: 2 })).toBeVisible()
  await expect(forwardButton).toBeEnabled()

  await forwardButton.click()
  await expect(dialog.getByRole('heading', { name: '角色与权限', level: 2 })).toBeVisible()

  // 3) 跨分类搜索与 Escape 清空搜索但不关闭弹窗
  await search.fill('在线设备')
  await expect(dialog.getByRole('heading', { name: '搜索结果', level: 2 })).toBeVisible()
  await expect(dialog.getByText('在线设备', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '修改密码' })).toHaveCount(0)

  await search.fill('动态验证码')
  await expect(dialog.getByRole('status')).toContainText('未找到相关设置')
  await expect(search).toBeFocused()
  await search.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '角色与权限', level: 2 })).toBeVisible()

  // 4) 快捷键 Ctrl+, 关闭与重新打开
  await page.keyboard.press('Control+,')
  await expect(dialog).toBeHidden()
  await page.keyboard.press('Control+,')
  await expect(dialog).toBeVisible()

  // 5) 直接访问深链 /settings?section=security 自动回到工作台并直接定位到对应分组
  await page.goto('/settings?section=security')
  await expect(page).toHaveURL(/\/(ai-agent|dashboard)$/)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '账号安全', level: 2 })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '开启两步验证' })).toHaveCount(0)
})

test('窄屏可切换分类，偏好刷新后保留并可确认恢复且无横向溢出', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/settings')

  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect(dialog).toBeVisible()

  const backgrounds = dialog.getByRole('group', { name: '深色背景' })
  await backgrounds.getByRole('button', { name: '自定义' }).click()
  await expect(dialog.getByLabel('自定义深色背景颜色')).toBeVisible()
  const labelBottom = await dialog
    .getByText('深色背景', { exact: true })
    .evaluate((el) => el.getBoundingClientRect().bottom)
  expect(await backgrounds.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThan(
    labelBottom,
  )
  expect(await backgrounds.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
    await backgrounds.evaluate((el) => el.clientWidth),
  )

  const categories = dialog.getByRole('combobox', { name: '设置分类' })
  await expect(categories).toHaveValue('appearance')
  await categories.selectOption('tables')
  await expect(dialog.getByRole('heading', { name: '数据表格', level: 2 })).toBeVisible()

  await dialog.getByRole('button', { name: /页面滚动/ }).click()
  await page.reload()
  await openSettingsByShortcut(page)
  await expect(dialog).toBeVisible()
  await categories.selectOption('tables')
  await expect(dialog.getByRole('button', { name: /页面滚动/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  await categories.selectOption('appearance')
  const resetPreferences = dialog.getByRole('button', { name: '恢复默认', exact: true })
  await resetPreferences.click()
  const reset = page.getByRole('alertdialog')
  await expect(reset).toBeVisible()
  await reset.getByRole('button', { name: '取消' }).click()
  await expect(reset).toBeHidden()

  await categories.selectOption('tables')
  await expect(dialog.getByRole('button', { name: /页面滚动/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  await categories.selectOption('appearance')
  await resetPreferences.click()
  await reset.getByRole('button', { name: '恢复默认', exact: true }).click()
  await categories.selectOption('tables')
  await expect(dialog.getByRole('button', { name: /卡片滚动/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})

test('设置弹窗中的侧边栏宽度与内边距即时应用、持久化并可恢复默认', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/settings?section=layout')

  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect(dialog).toBeVisible()
  const widthInput = dialog.getByRole('spinbutton', { name: '侧边栏宽度' })
  const panel = page.locator('[data-slot="sidebar-container"]')

  await expect(widthInput).toHaveValue('256')
  await widthInput.fill('320')
  await widthInput.press('Enter')
  await expect(widthInput).toHaveValue('320')
  await expect(panel).toHaveCSS('width', '320px')

  await page.reload()
  await expect(panel).toHaveCSS('width', '320px')

  await openSettingsByShortcut(page)
  await dialog
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '布局与密度' })
    .click()
  await expect(widthInput).toHaveValue('320')

  await widthInput.fill('420')
  await widthInput.press('Enter')
  await expect(panel).toHaveCSS('width', '400px')
  await widthInput.fill('180')
  await widthInput.press('Tab')
  await expect(widthInput).toHaveValue('200')
  await expect(panel).toHaveCSS('width', '200px')

  await dialog
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '界面外观' })
    .click()
  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await dialog
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '布局与密度' })
    .click()
  await expect(widthInput).toHaveValue('256')
  await expect(panel).toHaveCSS('width', '256px')
  await expect(dialog.getByText(/默认 256 px/)).toBeVisible()
})

test('浅色与深色背景独立应用、刷新保留并可恢复默认，自定义取色保持单行', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/system/users')
  await openSettingsByShortcut(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const choices = dialog.getByRole('group', { name: '深色背景' })
  const lightChoices = dialog.getByRole('group', { name: '浅色背景' })
  const content = page.locator('[data-slot="admin-content-column"]')
  const custom = dialog.getByLabel('自定义深色背景颜色')
  const charcoal = choices.getByRole('button', { name: '中性炭灰' })
  const black = choices.getByRole('button', { name: '默认', exact: true })
  await expect(choices.getByRole('button').first()).toHaveAttribute('title', '纯黑')
  await expect(black).toHaveAttribute('aria-pressed', 'true')
  const label = dialog.getByText('深色背景', { exact: true })
  const labelRight = await label.evaluate((el) => el.getBoundingClientRect().right)
  expect(await choices.evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThan(
    labelRight,
  )
  const defaultColor = await content.evaluate((node) => getComputedStyle(node).backgroundColor)
  await choices.getByRole('button', { name: '冷调近黑' }).click()
  await expect(content).toHaveCSS('background-color', 'oklch(0.145 0.012 260)')
  await black.click()
  await expect(content).toHaveCSS('background-color', 'oklch(0 0 0)')
  const list = content
    .locator('.bg-card')
    .filter({ has: page.getByRole('table', { includeHidden: true }) })
  const sidebar = page.locator('[data-slot="sidebar-inner"]')
  await expect(list).toHaveCSS('background-color', 'oklch(0 0 0)')
  await expect(sidebar).toHaveCSS('background-color', 'oklch(0 0 0)')
  const rowHeight = await choices.locator('..').evaluate((el) => el.offsetHeight)
  const customButton = choices.getByRole('button', { name: '自定义' })
  await customButton.click()
  await custom.fill('#182335')
  await expect(customButton).toHaveAttribute('title', '自定义 · #182335')
  expect(await choices.locator('..').evaluate((el) => el.offsetHeight)).toBe(rowHeight)
  await expect(content).toHaveCSS('background-color', 'rgb(24, 35, 53)')
  await charcoal.click()
  await expect(content).toHaveCSS('background-color', 'oklch(0.1822 0 0)')
  await customButton.click()
  await expect(custom).toHaveValue('#182335')

  await lightChoices.getByRole('button', { name: '雾蓝' }).click()
  await expect(content).toHaveCSS('background-color', 'rgb(24, 35, 53)')
  await page.reload()
  await expect(content).toHaveCSS('background-color', 'rgb(24, 35, 53)')
  await openSettingsByShortcut(page)
  await expect(custom).toHaveValue('#182335')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(content).toHaveCSS('background-color', 'rgb(239, 245, 252)')
  const mistCard = await list.evaluate((el) => getComputedStyle(el).backgroundColor)
  const mistSidebar = await sidebar.evaluate((el) => getComputedStyle(el).backgroundColor)
  await lightChoices.getByRole('button', { name: '暖米' }).click()
  await expect(content).toHaveCSS('background-color', 'rgb(250, 244, 232)')
  await expect(list).not.toHaveCSS('background-color', mistCard)
  await expect(sidebar).not.toHaveCSS('background-color', mistSidebar)
  await lightChoices.getByRole('button', { name: '纯白' }).click()
  await expect(content).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(list).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(sidebar).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await lightChoices.getByRole('button', { name: '自定义' }).click()
  const customLight = dialog.getByLabel('自定义浅色背景颜色')
  await customLight.fill('#162139')
  await expect(content).toHaveCSS('background-color', 'rgb(22, 33, 57)')
  await expect(list).not.toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(page.locator('html')).toHaveCSS('--foreground', '#ffffff')
  await page.reload()
  await expect(content).toHaveCSS('background-color', 'rgb(22, 33, 57)')
  await openSettingsByShortcut(page)
  await expect(customLight).toHaveValue('#162139')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(content).toHaveCSS('background-color', 'rgb(24, 35, 53)')
  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await expect(black).toHaveAttribute('aria-pressed', 'true')
  await expect(content).toHaveCSS('background-color', defaultColor)
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(content).toHaveCSS('background-color', 'oklch(0.988 0.002 250)')
})

test('无障碍深链可用键盘增强焦点，刷新后保留，窄屏可从分类进入', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/settings?section=accessibility')
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const focus = dialog.getByRole('checkbox', { name: '增强键盘焦点' })
  await expect(dialog.getByRole('heading', { name: '无障碍', level: 2 })).toBeVisible()
  await expect(focus).not.toBeChecked()
  await dialog.getByRole('button', { name: '灰阶辅助' }).focus()
  await page.keyboard.press('Tab')
  await expect(focus).toBeFocused()
  await page.keyboard.press('Space')
  await expect(focus).toBeChecked()
  await expect(focus).toHaveCSS('outline-width', '3px')
  await expect(focus).toHaveCSS('outline-style', 'solid')

  await page.setViewportSize({ width: 360, height: 800 })
  await page.reload()
  await openSettingsByShortcut(page)
  await dialog.getByRole('combobox', { name: '设置分类' }).selectOption('accessibility')
  await expect(focus).toBeChecked()
  await focus.uncheck()
  await expect(page.locator('html')).not.toHaveAttribute('data-enhanced-focus')
})

test('色觉辅助为状态增加符号，独立保存并在关闭时恢复自定义图表色', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/system/users')
  const badge = page.locator('table [data-status-tone="success"]').first()
  const icon = badge.locator('svg')
  const dot = badge.locator('span[aria-hidden=true]')
  await expect(badge).toBeVisible()
  await expect(icon).toBeHidden()
  await expect(dot).toBeVisible()
  await openSettingsByShortcut(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const navigation = dialog.getByRole('navigation', { name: '设置分类' })
  const accessibility = navigation.getByRole('button', { name: '无障碍', exact: true })
  const appearance = navigation.getByRole('button', { name: '界面外观', exact: true })
  const choices = dialog.getByRole('group', { name: '色觉辅助' })
  const root = page.locator('html')
  await dialog.getByLabel('浅色主题色', { exact: true }).fill('#335577')
  await expect(root).toHaveCSS('--chart-1', '#335577')
  await accessibility.click()
  for (const [label, mode] of [
    ['红绿辅助', 'red-green'],
    ['蓝黄辅助', 'blue-yellow'],
    ['灰阶辅助', 'monochrome'],
  ] as const) {
    /* oxlint-disable no-await-in-loop -- 每个色觉模式的断言依赖上一步生效后的计算样式，必须串行 */
    await choices.getByRole('button', { name: label }).click()
    await expect(root).toHaveAttribute('data-color-vision', mode)
    await expect(root).toHaveCSS('--primary', '#335577')
    await expect(root).not.toHaveCSS('--chart-1', '#335577')
    await expect(icon).toBeVisible()
    await expect(dot).toBeHidden()
    /* oxlint-enable no-await-in-loop */
  }
  const lightInk = await badge.evaluate((el) => getComputedStyle(el).color)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(badge).not.toHaveCSS('color', lightInk)
  await page.reload()
  await expect(root).toHaveAttribute('data-color-vision', 'monochrome')
  await expect(icon).toBeVisible()
  await openSettingsByShortcut(page)
  await accessibility.click()
  await page.emulateMedia({ colorScheme: 'light' })
  await choices.getByRole('button', { name: '标准' }).click()
  await expect(root).toHaveCSS('--chart-1', '#335577')
  await expect(icon).toBeHidden()
  await expect(dot).toBeVisible()

  await choices.getByRole('button', { name: '红绿辅助' }).click()
  await appearance.click()
  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await accessibility.click()
  await expect(choices.getByRole('button', { name: '标准' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(icon).toBeHidden()
})

test('无障碍偏好立即生效，最大字号可在窄屏使用，并随恢复默认重置', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.emulateMedia({
    colorScheme: 'light',
    reducedMotion: 'no-preference',
    contrast: 'no-preference',
  })
  await page.addInitScript(() => localStorage.setItem('layout_settings_modal_style', 'frosted'))
  await page.goto('/settings?section=accessibility')

  const root = page.locator('html')
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const category = dialog.getByRole('combobox', { name: '设置分类' })
  const motion = dialog.getByRole('group', { name: '减少动态效果' })
  const transparency = dialog.getByRole('group', { name: '降低透明度' })
  const contrast = dialog.getByRole('group', { name: '增强对比度' })
  const textScale = dialog.getByRole('group', { name: '界面字号' })
  const reducedMotion = motion.getByRole('button', { name: '始终开启' })
  const reducedTransparency = transparency.getByRole('button', { name: '始终开启' })
  const increasedContrast = contrast.getByRole('button', { name: '始终开启' })
  const largeText = textScale.getByRole('button', { name: '125%' })
  const description = dialog.getByText('让次要文字、输入框边框和表格分隔线更清晰。')

  await expect(dialog).not.toHaveCSS('backdrop-filter', 'none')
  const initialInk = await description.evaluate((el) => getComputedStyle(el).color)
  const initialDivider = await root.evaluate((el) =>
    getComputedStyle(el).getPropertyValue('--border'),
  )
  const initialFontSize = await description.evaluate((el) =>
    parseFloat(getComputedStyle(el).fontSize),
  )

  await reducedMotion.click()
  await expect(dialog).toHaveCSS('animation-name', 'none')
  await expect(dialog).toHaveCSS('transition-property', 'none')
  await reducedTransparency.click()
  await expect(dialog).toHaveCSS('backdrop-filter', 'none')
  await expect(page.locator('[data-slot="admin-header"]')).toHaveCSS('backdrop-filter', 'none')
  await increasedContrast.click()
  await expect(description).not.toHaveCSS('color', initialInk)
  await expect(root).not.toHaveCSS('--border', initialDivider)
  await textScale.getByRole('button', { name: '110%' }).click()
  await expect(root).toHaveCSS('font-size', '17.6px')
  await largeText.click()
  await expect(description).toHaveCSS('font-size', `${initialFontSize * 1.25}px`)
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await textScale.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)

  await page.reload()
  await openSettingsByShortcut(page)
  await category.selectOption('accessibility')
  await expect(reducedMotion).toHaveAttribute('aria-pressed', 'true')
  await expect(reducedTransparency).toHaveAttribute('aria-pressed', 'true')
  await expect(increasedContrast).toHaveAttribute('aria-pressed', 'true')
  await expect(largeText).toHaveAttribute('aria-pressed', 'true')
  await expect(description).toHaveCSS('font-size', `${initialFontSize * 1.25}px`)

  await category.selectOption('appearance')
  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await category.selectOption('accessibility')
  await expect(motion.getByRole('button', { name: '跟随系统' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(transparency.getByRole('button', { name: '跟随系统' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(contrast.getByRole('button', { name: '跟随系统' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(textScale.getByRole('button', { name: '100%' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(description).toHaveCSS('font-size', `${initialFontSize}px`)
})

test('无障碍设置实时跟随系统动效、透明度和对比度偏好', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addInitScript(() => {
    localStorage.setItem('vite-ui-theme', 'system')
    localStorage.setItem('verluma-light-background', 'custom')
    localStorage.setItem('verluma-custom-light-background', '#162139')
    localStorage.setItem('layout_settings_modal_style', 'frosted')
  })
  await page.goto('/system/users')
  const tableHeader = page.locator('[data-slot="table-head"]').first()
  await expect(tableHeader).toBeVisible()
  const initialDivider = await tableHeader.evaluate((el) => getComputedStyle(el).borderBottomColor)
  await openSettingsByShortcut(page)
  const root = page.locator('html')
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const session = await page.context().newCDPSession(page)
  await expect(dialog).not.toHaveCSS('backdrop-filter', 'none')

  await session.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
      { name: 'prefers-reduced-transparency', value: 'reduce' },
      { name: 'prefers-contrast', value: 'more' },
    ],
  })
  await expect(dialog).toHaveCSS('transition-property', 'none')
  await expect(dialog).toHaveCSS('backdrop-filter', 'none')
  await expect(root).toHaveCSS('--muted-foreground', '#ffffff')
  await expect(dialog).toHaveCSS('border-top-color', 'color(srgb 0.771569 0.782353 0.805882)')
  await expect(tableHeader).not.toHaveCSS('border-bottom-color', initialDivider)

  await session.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'no-preference' },
      { name: 'prefers-reduced-transparency', value: 'no-preference' },
      { name: 'prefers-contrast', value: 'no-preference' },
    ],
  })
  await expect(dialog).not.toHaveCSS('transition-property', 'none')
  await expect(dialog).not.toHaveCSS('backdrop-filter', 'none')
  await expect(root).not.toHaveCSS('--muted-foreground', '#ffffff')
  await expect(tableHeader).toHaveCSS('border-bottom-color', initialDivider)

  await session.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'dark' },
      { name: 'prefers-contrast', value: 'more' },
    ],
  })
  await expect(root).toHaveClass(/\bdark\b/)
  await expect(root).toHaveCSS('--muted-foreground', 'oklch(0.91973 0.00403 286.32)')
})

test('浅色与深色的主题色独立保存、应用和恢复', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await page.evaluate(() => {
    localStorage.setItem('verluma-theme-color-light', '#336699')
    localStorage.setItem('verluma-theme-color-dark', '#336699')
  })
  await page.reload()
  await openSettingsByShortcut(page)

  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect(dialog).toBeVisible()

  const light = dialog.getByLabel('浅色主题色', { exact: true })
  const dark = dialog.getByLabel('深色主题色', { exact: true })
  const root = page.locator('html')
  await expect(light).toHaveValue('#336699')
  await expect(dark).toHaveValue('#336699')

  await light.fill('#225588')
  await dark.fill('#ff8844')
  await expect(root).toHaveCSS('--primary', '#225588')
  await expect(root).toHaveCSS('--chart-1', '#225588')

  const colorModeGroup = dialog.getByRole('group', { name: '色彩模式' })
  await colorModeGroup.getByRole('button', { name: '深色', exact: true }).click()
  await expect(root).toHaveCSS('--primary', '#ff8844')
  await page.reload()
  await openSettingsByShortcut(page)
  await expect(light).toHaveValue('#225588')
  await expect(dark).toHaveValue('#ff8844')
  await expect(root).toHaveCSS('--primary', '#ff8844')

  await colorModeGroup.getByRole('button', { name: '跟随系统', exact: true }).click()
  await expect(root).toHaveCSS('--primary', '#225588')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveCSS('--primary', '#ff8844')
  await expect(root).toHaveCSS('--chart-1', '#ff8844')

  await dialog.getByRole('button', { name: '主题色选项' }).click()
  await page.getByRole('menuitem', { name: '恢复深色主题色默认值' }).click()
  await expect(root).toHaveCSS('--primary', 'oklch(0.955 0 0)')
  await page.reload()
  await openSettingsByShortcut(page)
  await expect(dark).toHaveValue('#f5f5f5')
  await expect(light).toHaveValue('#225588')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(root).toHaveCSS('--primary', '#225588')

  await dialog.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.reload()
  await openSettingsByShortcut(page)
  await expect(light).toHaveValue('#4a4a4a')
  await expect(dark).toHaveValue('#f5f5f5')
})

test('快捷搜索用方向键跨过可见区域时会完整滚出高亮项', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 420 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await installMockApi(page, 'admin')
  await page.goto('/')
  await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
  await page.keyboard.press('Control+f')

  const list = page.getByRole('dialog', { name: '快捷搜索' }).getByRole('listbox')
  const options = list.getByRole('option')
  await expect(options.last()).not.toBeInViewport()
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  const count = await options.count()

  /* oxlint-disable no-await-in-loop -- 每次按键后都要验证当下的高亮项完整可见。 */
  for (let index = 1; index < count; index++) {
    await page.keyboard.press('ArrowDown')
    await expect(options.nth(index)).toHaveAttribute('aria-selected', 'true')
    await expect(options.nth(index)).toBeInViewport({ ratio: 0.99 })
  }
  for (let index = count - 2; index >= 0; index--) {
    await page.keyboard.press('ArrowUp')
    await expect(options.nth(index)).toHaveAttribute('aria-selected', 'true')
    await expect(options.nth(index)).toBeInViewport({ ratio: 0.99 })
  }
  /* oxlint-enable no-await-in-loop */
})

test('快捷指令支持 ⌘F、⌘K 和 Ctrl+F，面板跟随设置窗口风格', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await installMockApi(page)
  await page.goto('/system/dicts')
  const palette = page.getByRole('dialog', { name: '快捷搜索' })
  await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
  function highlightColors(element: Element) {
    const { backgroundColor, color } = getComputedStyle(element)
    return [backgroundColor, color]
  }
  const trigger = page.getByRole('button', { name: '快捷指令和快捷搜索', exact: true })
  await expect(trigger).toHaveAttribute('title', '快捷指令和快捷搜索')
  await expect(trigger.locator('kbd')).toHaveText(/^(⌘K|Ctrl\+K)$/)
  const label = trigger.getByText('快捷指令…', { exact: true })
  await expect(label).toHaveCSS('white-space', 'nowrap')
  await expect(label).toHaveCSS('text-overflow', 'ellipsis')
  await page.keyboard.press('Meta+f')
  await expect(palette).toHaveAttribute('data-settings-style', 'shadcn')
  await expect(palette).toHaveCSS('backdrop-filter', 'none')
  await page.keyboard.type('dicts')
  await expect(palette.getByRole('combobox')).toHaveValue('dicts')
  await expect(palette.getByRole('option', { name: /字典管理/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette).toBeHidden()

  await openSettingsByShortcut(page)
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  // 侧栏菜单单独调色。快捷指令的高亮沿用经典设置窗口的当前分类。
  const currentCategory = settings.locator('button[aria-current="page"]')
  await expect(settings).toHaveAttribute('data-settings-style', 'shadcn')
  const lightHighlight = await currentCategory.evaluate(highlightColors)
  expect(lightHighlight[0]).not.toBe('rgba(0, 0, 0, 0)')
  await settings.getByRole('button', { name: '磨砂玻璃', exact: true }).click()
  await expect(settings).toHaveAttribute('data-settings-style', 'frosted')
  const glass = await settings.evaluate((el) => getComputedStyle(el).backdropFilter)
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await page.keyboard.press('Control+f')
  await expect(palette).toHaveAttribute('data-settings-style', 'frosted')
  expect(glass).toContain('blur(')
  await expect(palette).toHaveCSS('backdrop-filter', glass)
  const options = palette.getByRole('option')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => options.first().evaluate(highlightColors)).toEqual(lightHighlight)
  await expect(options.first()).toHaveCSS('background-image', 'none')
  await page.keyboard.press('ArrowDown')
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => options.nth(1).evaluate(highlightColors)).toEqual(lightHighlight)
  await expect(options.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.keyboard.press('Escape')
  await expect(palette).toBeHidden()

  await openSettingsByShortcut(page)
  await settings.getByRole('button', { name: '经典 shadcn', exact: true }).click()
  await expect(settings).toHaveAttribute('data-settings-style', 'shadcn')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  const darkHighlight = await currentCategory.evaluate(highlightColors)
  expect(darkHighlight).not.toEqual(lightHighlight)
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await page.keyboard.press('Meta+k')
  await expect(palette).toHaveCSS('backdrop-filter', 'none')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => options.first().evaluate(highlightColors)).toEqual(darkHighlight)
})

test('标签栏底色与顶栏分割线互斥，刷新后保留选择', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/system/users')
  const header = page.locator('[data-slot="admin-header"]')
  const bar = page.locator('[data-slot="tab-bar"]')
  const transparent = 'rgba(0, 0, 0, 0)'
  await expect(header).toHaveCSS('border-bottom-color', transparent)
  await expect(bar).not.toHaveCSS('background-color', transparent)

  await page.locator('[data-sidebar="footer"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await dialog.getByRole('button', { name: '布局与密度' }).click()
  const background = dialog.getByRole('group', { name: '标签栏背景' })
  await background.getByRole('button', { name: '分割线' }).click()
  await expect(header).not.toHaveCSS('border-bottom-color', transparent)
  await expect(bar).toHaveCSS('background-color', transparent)
  await page.reload()
  await expect(header).not.toHaveCSS('border-bottom-color', transparent)
  await expect(bar).toHaveCSS('background-color', transparent)
})
