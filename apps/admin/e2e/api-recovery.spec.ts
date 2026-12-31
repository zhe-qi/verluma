import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test.beforeEach(async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在开发服务器模拟接口和页面故障')
  await installMockApi(page)
})

test('强制改密成功后只重试读取资料，确认身份后才请求目标页一次', async ({ page }) => {
  let writes = 0
  let reads = 0
  const requests: boolean[] = []
  await page.route('**/api/rpc/admin/auth/me', (route) => {
    if (++reads === 2) {
      return route.fulfill({ status: 503, body: 'Service Unavailable' })
    }
    const user = { ...ADMIN_PROFILE.user, mustChangePassword: writes === 0 }
    return route.fulfill({ json: { json: { ...ADMIN_PROFILE, user } } })
  })
  await page.route('**/api/rpc/admin/auth/changePassword', (route) => {
    writes++
    return route.fulfill({ json: { json: { changed: true } } })
  })
  await page.route('**/api/rpc/admin/params/list', (route) => {
    requests.push(reads >= 3)
    return route.fallback()
  })
  await page.goto('/system/params')
  const dialog = page.getByRole('dialog', { name: '请先修改密码' })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('当前密码', { exact: true }).fill('Example-old-1234')
  await dialog.getByLabel('新密码', { exact: true }).fill('Ｅxample-old-1234')
  await dialog.getByLabel('确认新密码', { exact: true }).fill('Ｅxample-old-1234')
  await dialog.getByRole('button', { name: '确认修改' }).click()
  await expect(dialog.getByText('新密码不能与当前密码相同或等价')).toBeVisible()
  expect(writes).toBe(0)
  await dialog.getByLabel('新密码', { exact: true }).fill('Example-new-1234')
  await dialog.getByLabel('确认新密码', { exact: true }).fill('Example-new-1234')
  await dialog.getByRole('button', { name: '确认修改' }).click()
  const updated = page.getByRole('dialog', { name: '密码修改成功' })
  await expect(updated).toBeVisible()
  await expect(page.locator('input[type="password"]')).toHaveCount(0)
  expect(requests).toEqual([])
  await updated.getByRole('button', { name: '重新读取账号信息' }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  expect(writes).toBe(1)
  expect(requests).toEqual([true])
})

test('要求绑定两步验证时不预取工作台', async ({ page }) => {
  let reads = 0
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ json: { json: { ...ADMIN_PROFILE, twoFactorRequired: true } } }),
  )
  await page.route('**/api/rpc/admin/dashboard/workbench', (route) => {
    reads++
    return route.fallback()
  })
  await page.goto('/dashboard')
  await expect(page.getByRole('dialog', { name: '请先开启两步验证' })).toBeVisible()
  expect(reads).toBe(0)
})

test('API 重启后自动恢复受保护页面并保留原地址', async ({ page }) => {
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
  let failing = true
  await page.route('**/api/rpc/admin/params/list', (route) =>
    failing ? route.fulfill({ status: 500, body: 'Internal Server Error' }) : route.fallback(),
  )

  await page.goto('/system/params')
  await expect(page.getByText('加载失败', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '字典管理' })).toBeVisible()

  failing = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
})

test('认证接口返回 403 时保留当前地址并显示无权限', async ({ page }) => {
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ status: 403, body: 'Forbidden' }),
  )

  await page.goto('/system/params')
  await expect(page.getByRole('heading', { name: '403', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/system\/params$/)
})

test('业务请求被拒后刷新登录资料，资料自身返回 403 不会递归重试', async ({ page }) => {
  await page.goto('/system/params')
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  let refreshes = 0
  let interactions = 0
  await page.route('**/api/rpc/admin/auth/me', (route) => {
    // 首次输入会上报一次活动，业务拒绝引起的资料刷新仍需单独计数。
    if (route.request().headers()['x-verluma-activity'] === '1') {
      interactions++
      return route.fallback()
    }
    refreshes++
    return refreshes === 1 ? route.fulfill({ status: 403, body: 'Forbidden' }) : route.fallback()
  })
  await page.route('**/api/rpc/admin/params/list', (route) =>
    route.fulfill({ status: 403, body: 'Forbidden' }),
  )
  const search = page.getByPlaceholder('搜索参数键或名称...')
  const refresh = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/rpc/admin/auth/me') &&
      !response.request().headers()['x-verluma-activity'],
  )
  await search.fill('无权查看')
  await search.press('Enter')
  expect((await refresh).status()).toBe(403)
  await expect(page.getByText('加载失败', { exact: true })).toBeVisible()
  await search.clear()
  await expect(page.getByRole('row', { name: /sys\.site_name/ })).toBeVisible()
  expect(refreshes).toBe(1)
  expect(interactions).toBe(1)
})

test('认证接口返回 401 时跳转登录并保留回跳地址', async ({ page }) => {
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
