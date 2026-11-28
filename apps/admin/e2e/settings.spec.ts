import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('设置分类支持直达、跨分类搜索和浏览器返回', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/settings?section=access')

  const categories = page.getByRole('navigation', { name: '设置分类' })
  await expect(page.getByRole('heading', { name: '角色与权限' })).toBeVisible()
  await expect(categories.getByRole('link', { name: '角色与权限' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(categories.getByRole('link', { name: '角色与权限' })).toHaveCSS(
    'border-left-width',
    '0px',
  )
  await expect(page.getByText('所属部门', { exact: true })).toBeVisible()
  await categories.getByRole('link', { name: '界面外观' }).click()
  await expect(page.getByRole('heading', { name: '界面外观' })).toBeVisible()

  const search = page.getByRole('textbox', { name: '搜索设置' })
  await search.fill('动态验证码')
  await expect(page.getByRole('heading', { name: '搜索结果' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '账号安全' })).toBeVisible()
  await expect(page.getByRole('button', { name: '开启两步验证' })).toBeVisible()
  await expect(page.getByRole('button', { name: '修改密码' })).toHaveCount(0)
  await search.fill('无对应设置项')
  await expect(page.getByRole('status')).toContainText('未找到相关设置')
  await search.press('Escape')
  await expect(page.getByRole('heading', { name: '界面外观' })).toBeVisible()

  await page.goBack()
  await expect(page.getByRole('heading', { name: '角色与权限' })).toBeVisible()
})

test('窄屏可切换分类，偏好刷新后保留并可确认恢复', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/settings')

  const categories = page.getByRole('combobox', { name: '设置分类' })
  await expect(categories).toHaveValue('appearance')
  await categories.selectOption('tables')
  await expect(page).toHaveURL(/section=tables/)
  await expect(page.getByRole('heading', { name: '数据表格' })).toBeVisible()
  await page.getByRole('button', { name: '页面滚动' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: '页面滚动' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  await page.getByRole('button', { name: '恢复默认偏好' }).click()
  const reset = page.getByRole('alertdialog')
  await expect(reset).toBeVisible()
  await reset.getByRole('button', { name: '取消' }).click()
  await expect(page.getByRole('button', { name: '页面滚动' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await page.getByRole('button', { name: '恢复默认偏好' }).click()
  await reset.getByRole('button', { name: '恢复默认', exact: true }).click()
  await expect(page.getByRole('button', { name: '卡片滚动' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})
