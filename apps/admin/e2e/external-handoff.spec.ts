import { expect, test, type Page } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

const ref = 'a'.repeat(43)
const url = '/system/dicts#handoff=' + ref

async function setup(page: Page, wait?: Promise<void>) {
  await installMockApi(page)
  const calls: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.includes('/api/rpc/admin/')) {
      calls.push(path.split('/').at(-1)!)
    }
  })
  await page.route('**/api/rpc/admin/externalDicts/open', async (route) => {
    expect(route.request().postDataJSON()?.json).toEqual({ ref })
    await wait
    await route.fulfill({
      json: { json: { kind: 'draft', draft: { code: 'order_status', name: '订单状态' } } },
    })
  })
  await page.goto(url)
  return calls
}

test.describe('外部字典交接', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '固定交接响应，禁止访问开发账号')
  test('断网时保留引用，重试后才预填并清理链接', async ({ page }) => {
    await installMockApi(page)
    let online = false
    await page.route('**/api/rpc/admin/externalDicts/open', (route) => {
      expect(route.request().postDataJSON().json).toEqual({ ref })
      return online
        ? route.fulfill({
            json: { json: { kind: 'draft', draft: { code: 'order_status', name: '订单状态' } } },
          })
        : route.abort('internetdisconnected')
    })
    await page.goto(url)
    const retry = page.getByRole('button', { name: '重试', exact: true })
    await expect(retry).toBeVisible()
    await expect(page).toHaveURL(url)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText(/交接链接已失效/)).toHaveCount(0)
    online = true
    await retry.click()
    await expect(page.getByRole('dialog').getByLabel('字典名称')).toHaveValue('订单状态')
    await expect(page).toHaveURL('/system/dicts')
    await expect(retry).toBeHidden()
  })

  for (const [status, code] of [
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ] as const) {
    test(`交接被拒绝或已到期（${status}）时清除引用且不显示对象`, async ({ page }) => {
      await installMockApi(page)
      await page.route('**/api/rpc/admin/externalDicts/open', (route) =>
        route.fulfill({ status, json: { json: { defined: true, code, message: '敏感字典名' } } }),
      )
      await page.goto(url)
      await expect(page.getByText(/交接链接已失效/)).toBeVisible()
      await expect(page).toHaveURL('/system/dicts')
      await expect(page.getByText('敏感字典名')).toHaveCount(0)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
    })
  }

  test('预填后仅点击保存才走正常创建流程', async ({ page }) => {
    const calls = await setup(page)
    const dialog = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(dialog.getByLabel('字典编码')).toHaveValue('order_status')
    await expect(dialog.getByLabel('字典名称')).toHaveValue('订单状态')
    await expect(page).toHaveURL(/\/system\/dicts$/)
    expect(calls).not.toContain('create')
    await dialog.getByLabel('字典名称').fill('我的订单状态')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(calls.filter((c) => c === 'create')).toHaveLength(1)
  })
  test('交接晚于用户编辑时保留未保存输入', async ({ page }) => {
    const gate = Promise.withResolvers<void>()
    const calls = await setup(page, gate.promise)
    await expect.poll(() => calls).toContain('open')
    await page.getByRole('button', { name: '新建字典' }).click()
    const field = page.getByRole('dialog', { name: '新建数据字典' }).getByLabel('字典名称')
    await field.fill('人工输入')
    gate.resolve()
    await expect(page.getByText(/请先处理当前字典操作/)).toBeVisible()
    await expect(field).toHaveValue('人工输入')
    expect(calls).not.toContain('create')
  })
})
