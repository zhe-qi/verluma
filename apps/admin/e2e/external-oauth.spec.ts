import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

const params = new URLSearchParams({
  client_id: 'test-cli',
  scope: 'notice:read notice:list notice:draft notice:propose role:read user:read dict:read',
  resource: 'https://api.example.test/api/admin/mcp',
  redirect_uri: 'http://127.0.0.1:41827/callback',
  ba_pl: 'test-session',
})
const signedKeys = Array.from(params.keys())
for (const key of signedKeys) {
  params.append('ba_param', key)
}
params.set('sig', 'test-signature')
const grants = [{ id: 'grant-1', clientId: 'test-cli', scopes: ['notice:read', 'skills:read'] }]

test.describe('外部助手授权', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用签名查询与授权响应夹具')
  for (const accept of [true, false]) {
    test(
      accept ? '显示新增、保留与移除范围，同意后返回客户端' : '取消时保留原授权，原样带回签名参数',
      async ({ page }) => {
        await installMockApi(page)
        await page.setViewportSize({ width: 360, height: 800 })
        await page.route('**/api/auth/oauth2/public-client-prelogin', (route) =>
          route.fulfill({ json: { client_id: 'test-cli', client_name: '示例终端' } }),
        )
        await page.route('**/api/auth/oauth2/get-consents', (route) =>
          route.fulfill({ json: grants }),
        )
        const target = params.get('redirect_uri')! + (accept ? '?code=ok' : '?error=access_denied')
        await page.route('http://127.0.0.1:41827/**', (route) => route.fulfill({ body: '完成' }))
        await page.route('**/api/auth/oauth2/consent', (route) =>
          route.fulfill({ json: { redirect: true, url: target } }),
        )
        await page.goto('/oauth/consent?' + params.toString())
        await expect(page.getByText(/示例终端.*admin/)).toBeVisible()
        await Promise.all(
          (
            [
              ['查询公告', '保留'],
              ['浏览公告列表', '新增'],
              ['预填现有公告草稿', '新增'],
              ['提出公告草稿修改', '新增'],
              ['核对所选角色的成员关系', '新增'],
              ['查询可见角色成员', '新增'],
              ['查询字典', '新增'],
              ['阅读可用工具', '移除'],
            ] as const
          ).map(([scope, change]) =>
            expect(page.getByRole('listitem').filter({ hasText: scope })).toContainText(change),
          ),
        )
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          360,
        )
        const request = page.waitForRequest('**/api/auth/oauth2/consent')
        await page.getByRole('button', { name: accept ? '允许访问' : '取消授权请求' }).click()
        expect((await request).postDataJSON()).toEqual({ accept, oauth_query: params.toString() })
        await expect(page).toHaveURL(target)
      },
    )
  }
  test('签名参数缺失时不发送同意请求', async ({ page }) => {
    await installMockApi(page)
    await page.goto('/oauth/consent?client_id=test-cli&scope=dict%3Aread')
    await expect(page.getByRole('alert')).toContainText('无法确认这次授权请求')
    await expect(page.getByRole('button', { name: '允许访问' })).toHaveCount(0)
  })
  test('撤销时登录复验已过期，引导回账号安全且保留原授权', async ({ page }) => {
    await installMockApi(page)
    await page.route('**/api/auth/oauth2/get-consents', (route) => route.fulfill({ json: grants }))
    await page.route('**/api/auth/oauth2/delete-consent', (route) =>
      route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } }),
    )
    await page.goto('/settings?section=security')
    await page.getByRole('button', { name: '撤销授权' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('button', { name: '撤销授权' }).click()
    await expect(page.getByText('请重新登录管理台，再回到“账号安全”管理授权。')).toBeVisible()
    await expect(dialog).toContainText('test-cli')
  })
  test('在账号安全中确认撤销，刷新后移除对应授权', async ({ page }) => {
    await installMockApi(page)
    let revoked: unknown
    await page.route('**/api/auth/oauth2/get-consents', (route) =>
      route.fulfill({ json: revoked ? [] : grants }),
    )
    await page.route('**/api/auth/oauth2/delete-consent', (route) => {
      revoked = route.request().postDataJSON()
      return route.fulfill({ json: { success: true } })
    })
    await page.goto('/settings?section=security')
    await page.getByRole('button', { name: '撤销授权' }).click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText('test-cli')
    expect(revoked).toBeUndefined()
    await dialog.getByRole('button', { name: '撤销授权' }).click()
    await expect(page.getByText('已授权的外部助手')).toHaveCount(0)
    expect(revoked).toEqual({ id: 'grant-1' })
  })
})
