import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('英文界面翻译接口返回的预置名称，编辑表单保留原值', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定种子响应验证预置文案')
  await installMockApi(page, 'admin')
  await page.goto('/system/params')
  await page.getByRole('button', { name: '切换语言' }).click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await expect(page).toHaveTitle('Verluma Admin Platform')
  const row = page.getByRole('row', { name: /sys\.site_name/ })
  await expect(row.getByRole('cell', { name: 'Platform name', exact: true })).toBeVisible()
  await row.getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByRole('textbox', { name: 'Parameter name', exact: true })).toHaveValue(
    '平台名称',
  )

  await page.goto('/system/dicts')
  await expect(page.getByRole('cell', { name: 'Record status', exact: true })).toBeVisible()
  await page.goto('/system/roles')
  await expect(page.getByRole('cell', { name: 'Super administrator', exact: true })).toBeVisible()
  await page.goto('/system/departments')
  await expect(page.getByText('Headquarters', { exact: true })).toBeVisible()
  await page.goto('/system/users')
  const adminRow = page.getByRole('row').filter({ hasText: 'admin@verluma.dev' })
  await expect(adminRow.getByText('System super admin', { exact: true })).toBeVisible()
  await expect(adminRow.getByRole('cell', { name: 'Headquarters', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /System super admin.*@admin/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: '正常使用', exact: true })).toBeVisible()
})

test.describe('无登录会话', () => {
  test.use({ locale: 'en-US', storageState: { cookies: [], origins: [] } })

  test('登录页默认使用简体中文，切换后保留当前地址和语言偏好', async ({ page }) => {
    await installMockApi(page, 'admin')
    await page.goto('/sign-in?redirect=%2F#credentials')

    const html = page.locator('html')
    const metaTitle = page.locator('meta[name="title"]')
    const chineseSwitch = page.getByRole('button', { name: '切换语言' })

    await expect(html).toHaveAttribute('lang', 'zh-CN')
    await expect(metaTitle).toHaveAttribute('content', 'Verluma 管理控制台')
    await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible()
    const signInUrl = page.url()

    await chineseSwitch.focus()
    await chineseSwitch.press('Enter')
    await expect(page.getByRole('menuitem', { name: '简体中文' })).toHaveAttribute(
      'aria-current',
      'true',
    )
    await page.getByRole('menuitem', { name: 'English' }).click()

    await expect(html).toHaveAttribute('lang', 'en')
    await expect(metaTitle).toHaveAttribute('content', 'Verluma Admin Console')
    await expect(page).toHaveURL(signInUrl)
    await expect(page.getByRole('heading', { name: 'Sign in to the console' })).toBeVisible()

    await page.reload()
    await expect(html).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('button', { name: 'Switch language' })).toBeVisible()
  })
})

test('管理台顶栏切换语言后保留当前地址和登录会话', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/')
  await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
  const dashboardUrl = page.url()
  const html = page.locator('html')
  const chineseSwitch = page.getByRole('button', { name: '切换语言' })
  const englishSwitch = page.getByRole('button', { name: 'Switch language' })

  await chineseSwitch.click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(page).toHaveURL(dashboardUrl)
  await expect(page.getByRole('button', { name: 'Last 30 days' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'System preset' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Workbench history' })).toBeVisible()
  await expect(page.getByText('Sign-in success rate', { exact: true })).toBeVisible()
  await expect(page.getByText('Sign-ins by client', { exact: true })).toBeVisible()

  await englishSwitch.click()
  await expect(page.getByRole('menuitem', { name: 'English' })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await page.getByRole('menuitem', { name: '简体中文' }).click()

  await expect(html).toHaveAttribute('lang', 'zh-CN')
  await expect(page).toHaveURL(dashboardUrl)
  await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '系统预设' })).toBeVisible()
  await expect(page.getByText('登录成功率', { exact: true })).toBeVisible()
  await expect(chineseSwitch).toBeVisible()
})
