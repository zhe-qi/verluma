import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('API 重启后自动恢复受保护页面并保留原地址', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在开发服务器验证自动恢复')
  await installMockApi(page)
  let restarting = true
  await page.route('**/api/rpc/admin/auth/me', async (route) => {
    if (restarting) {
      await route.fulfill({ status: 503, body: '管理台尚未连接到 Verluma API' })
      return
    }
    await route.fallback()
  })

  const path = '/system/params?recovery=1'
  const unavailable = page.waitForResponse('**/api/rpc/admin/auth/me')
  await page.goto(path)
  expect((await unavailable).status()).toBe(503)
  restarting = false

  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  await expect(page).toHaveURL((url) => url.pathname + url.search === path)
})

test('真实 500 保留错误页，并支持重试当前页面', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口错误')
  await installMockApi(page)
  let failing = true
  let authRequests = 0
  await page.route('**/api/rpc/admin/auth/me', async (route) => {
    authRequests++
    if (failing) {
      await route.fulfill({
        status: 500,
        json: {
          json: {
            defined: false,
            code: 'INTERNAL_SERVER_ERROR',
            message: '测试错误',
            data: { traceId: 'trace-e2e-route-500' },
          },
        },
      })
      return
    }
    await route.fallback()
  })

  await page.goto('/system/params')
  await expect(page.getByRole('heading', { name: '500', exact: true })).toBeVisible()
  await expect(page.getByText('追踪标识：trace-e2e-route-500')).toBeVisible()
  expect(authRequests).toBe(1)

  failing = false
  await page.getByRole('button', { name: '重试当前页面' }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  expect(authRequests).toBe(2)
})

test('列表接口返回 500 时可在内容区重试', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口错误')
  await installMockApi(page)
  let failing = true
  await page.route('**/api/rpc/admin/params/list', (route) =>
    failing ? route.fulfill({ status: 500, body: 'Internal Server Error' }) : route.fallback(),
  )

  await page.goto('/system/params')
  await expect(page.getByText('加载失败', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '字典管理' })).toBeVisible()

  failing = false
  await page.getByRole('button', { name: '重新加载' }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
})

test('认证接口返回 403 时保留当前地址并显示无权限', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口错误')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ status: 403, body: 'Forbidden' }),
  )

  await page.goto('/system/params')
  await expect(page.getByRole('heading', { name: '403', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/system\/params$/)
})

test('认证接口返回 401 时跳转登录并保留回跳地址', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口错误')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ status: 401, body: 'Unauthorized' }),
  )

  const path = '/system/params?recovery=session'
  await page.goto(path)
  await expect(page).toHaveURL(
    (url) => url.pathname === '/sign-in' && url.searchParams.get('redirect') === path,
  )
})

test('认证请求连接失败时显示网络提示并可重试', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟网络错误')
  await installMockApi(page)
  await page.route(
    '**/api/rpc/admin/auth/me',
    async (route) => {
      await page.context().setOffline(true)
      await route.abort('internetdisconnected')
    },
    { times: 1 },
  )

  const path = '/system/params?recovery=network'
  await page.goto(path)
  await expect(page.getByRole('heading', { name: '无法连接到服务' })).toBeVisible()

  await page.context().setOffline(false)
  await page.getByRole('button', { name: '重试当前页面' }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  await expect(page).toHaveURL((url) => url.pathname + url.search === path)
})

test('前端渲染异常显示页面错误', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在开发服务器模拟渲染异常')
  await installMockApi(page)
  await page.route(/\/src\/features\/system\/params\/index\.tsx(?:\?|$)/, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: 'export function ParamsPage() { throw new TypeError("模拟组件渲染异常") }',
    }),
  )

  await page.goto('/system/params')
  await expect(page.getByRole('heading', { name: '页面发生异常' })).toBeVisible()
  await expect(page).toHaveURL(/\/system\/params$/)
})
