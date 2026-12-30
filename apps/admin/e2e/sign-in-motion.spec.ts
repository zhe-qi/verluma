import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test.use({ storageState: { cookies: [], origins: [] } })

test('确认使用 Cap.js 后才显示保护提示', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口下切换人机验证方式')
  await installMockApi(page, 'admin')
  const provider = Promise.withResolvers<void>()
  await page.route('**/api/auth/captcha/challenge*', async (route) => {
    await provider.promise
    await route.fulfill({ json: { provider: 'cap' } })
  })
  await page.goto('/sign-in')
  const notice = page.getByText('已启用 Cap.js 人机校验保护')
  try {
    await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible()
    await expect(notice).toBeHidden()
  } finally {
    provider.resolve()
  }
  await expect(notice).toBeVisible()
})

test('未知人机验证方式不显示保护提示，也不能使用测试令牌登录', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟无效配置')
  await installMockApi(page, 'admin')
  await page.route('**/api/auth/captcha/challenge*', (route) =>
    route.fulfill({ json: { provider: 'unknown' } }),
  )
  let attempts = 0
  await page.route('**/api/auth/sign-in/username', (route) => {
    attempts++
    return route.fallback()
  })
  await page.goto('/sign-in')
  await page.getByRole('button', { name: /^admin\b/ }).click()
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByText('人机验证未通过，请重试')).toBeVisible()
  await expect(page.getByText('已启用 Cap.js 人机校验保护')).toBeHidden()
  expect(attempts).toBe(0)
})

test('等待安全校验和登录响应时显示对应状态', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口下控制响应时序')
  await installMockApi(page, 'admin')
  const captcha = Promise.withResolvers<void>()
  const signIn = Promise.withResolvers<void>()
  let probes = 0
  await page.route('**/api/auth/captcha/challenge*', async (route) => {
    probes++
    await captcha.promise
    await route.fallback()
  })
  await page.route('**/api/auth/sign-in/username', async (route) => {
    await signIn.promise
    await route.fallback()
  })
  await page.goto('/sign-in')
  await page.getByRole('button', { name: /^admin\b/ }).click()
  await page.getByRole('button', { name: '登录', exact: true }).click()
  try {
    await expect(page.getByRole('button', { name: '正在安全校验' })).toBeDisabled()
    captcha.resolve()
    await expect(page.getByRole('button', { name: '正在登录' })).toBeDisabled()
    await expect(page.getByText('已启用 Cap.js 人机校验保护')).toBeHidden()
    expect(probes).toBe(1)
  } finally {
    captcha.resolve()
    signIn.resolve()
  }
  await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
})
