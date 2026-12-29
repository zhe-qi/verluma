import { expect, test, type Page } from '@playwright/test'

import { installMockApi, type MockRole } from './fixtures/mock-api'

const dictTypeId = '0195b4e2-0000-7000-8000-000000000301'

async function openItems(
  page: Page,
  values = ['alpha', 'bravo', 'charlie'],
  role: MockRole = 'admin',
) {
  const timestamp = new Date().toISOString()
  const items = values.map((value, index) => ({
    id: `0195b4e2-0000-7000-8000-${String(310 + index).padStart(12, '0')}`,
    dictTypeId,
    dictCode: 'record_status',
    value,
    label: value.toUpperCase(),
    status: 'active',
    sortOrder: index,
    isDefault: false,
    description: null,
    extra: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }))
  await page.context().clearCookies({ name: 'verluma_mock_role' })
  await installMockApi(page, role)
  await page.route('**/api/rpc/admin/dicts/listItems', (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { page: number; pageSize: number }
    }
    const offset = (input.page - 1) * input.pageSize
    return route.fulfill({
      json: {
        json: {
          items: items.slice(offset, offset + input.pageSize),
          pagination: {
            ...input,
            total: items.length,
            totalPages: Math.ceil(items.length / input.pageSize),
          },
        },
      },
    })
  })
  await page.goto('/system/dicts')
  await page.getByRole('button', { name: '字典项', exact: true }).click()
  const drawer = page.getByRole('dialog')
  const rows = drawer.locator('tbody tr')
  await expect(rows).toHaveCount(Math.min(50, items.length))
  return { drawer, rows, items }
}

test.beforeEach(() => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控请求验证响应乱序和连接中断')
})

test('预置状态可改标签但不可删除，业务扩展项仍可删除', async ({ page }) => {
  const { rows } = await openItems(page, ['active', 'disabled', 'pending'])
  await Promise.all(
    [rows.first(), rows.nth(1)].map(async (row) => {
      await expect(row.getByRole('button', { name: '删除字典项' })).toBeDisabled()
      await expect(row.getByRole('button', { name: '编辑字典项' })).toBeEnabled()
    }),
  )
  await expect(rows.last().getByRole('button', { name: '删除字典项' })).toBeEnabled()
})

test('两行同时改名，第一行失败只撤回该行，重新打开仍显示第二行已保存的标签', async ({ page }) => {
  const { drawer, rows, items } = await openItems(page)
  const firstResponse = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/dicts/updateItem', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { id: string; label: string }
    }
    if (input.id === items[0]!.id) {
      await firstResponse.promise
      await route.abort('failed')
      return
    }
    const item = items.find((row) => row.id === input.id)!
    item.label = input.label
    await route.fulfill({ json: { json: item } })
  })

  async function renameRow(index: number, label: string) {
    await rows.nth(index).getByRole('button', { name: '编辑字典项' }).click()
    await drawer.getByRole('textbox', { name: '标签' }).fill(label)
    await drawer.getByRole('button', { name: '保存标签' }).click()
    await expect(rows.nth(index)).toContainText(label)
  }
  await renameRow(0, '第一行新名')
  await renameRow(1, '第二行新名')
  await expect.poll(() => items[1]!.label).toBe('第二行新名')
  firstResponse.resolve()
  await expect(rows.first()).toContainText('ALPHA')
  await expect(page.getByText(/未能确认将 alpha 改名为「第一行新名」/)).toBeVisible()
  await expect(rows.nth(1)).toContainText('第二行新名')
  await page.reload()
  await page.getByRole('button', { name: '字典项', exact: true }).click()
  await expect(rows.nth(1)).toContainText('第二行新名')
})

test('指针拖动立即改变顺序，请求失败后按服务端顺序恢复', async ({ page }) => {
  const { drawer, rows, items } = await openItems(page)
  const release = Promise.withResolvers<void>()
  const requestReceived = page.waitForRequest('**/api/rpc/admin/dicts/moveItem')
  await page.route('**/api/rpc/admin/dicts/moveItem', async (route) => {
    await release.promise
    await route.abort('failed')
  })
  const handle = drawer.getByRole('button', { name: '调整排序：CHARLIE' })
  await handle.dragTo(rows.first(), { targetPosition: { x: 60, y: 3 } })
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  expect((await requestReceived).postDataJSON()).toMatchObject({
    json: { dictTypeId, id: items[2]!.id, targetId: items[0]!.id, placement: 'before' },
  })
  await expect(rows.first()).toContainText('CHARLIE')
  release.resolve()
  await expect(rows.first()).toContainText('ALPHA')
  await expect(rows.last()).toContainText('CHARLIE')
})

test('连续拖动同一行两次，第二次立即显示，刷新后顺序一致', async ({ page }) => {
  const { drawer, rows, items } = await openItems(page)
  const firstResponse = Promise.withResolvers<void>()
  const requests: string[] = []
  await page.route('**/api/rpc/admin/dicts/moveItem', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { id: string; targetId: string; placement: string }
    }
    requests.push(input.targetId)
    if (requests.length === 1) {
      await firstResponse.promise
    }
    const source = items.findIndex((item) => item.id === input.id)
    const [moved] = items.splice(source, 1)
    const target = items.findIndex((item) => item.id === input.targetId)
    items.splice(target + Number(input.placement === 'after'), 0, moved!)
    await route.fulfill({ json: { json: { moved: true } } })
  })
  const handle = drawer.getByRole('button', { name: '调整排序：ALPHA' })
  async function dragAfter(index: number) {
    const target = rows.nth(index)
    const height = await target.evaluate((row) => row.clientHeight)
    await handle.dragTo(target, { targetPosition: { x: 60, y: height - 3 } })
  }

  await dragAfter(1)
  await expect(rows.nth(1)).toContainText('ALPHA')
  await dragAfter(2)
  await expect(rows.last()).toContainText('ALPHA')
  expect(requests).toHaveLength(1)
  firstResponse.resolve()
  await expect.poll(() => items.map((item) => item.value)).toEqual(['bravo', 'charlie', 'alpha'])
  await page.reload()
  await page.getByRole('button', { name: '字典项', exact: true }).click()
  await expect(rows.last()).toContainText('ALPHA')
})

test('超过 50 项时可翻页，再次打开同一字典从第一页开始', async ({ page }) => {
  const values = Array.from({ length: 51 }, (_, index) => `value_${index}`)
  const { drawer, rows } = await openItems(page, values)
  await drawer.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('VALUE_50')
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await page.getByRole('button', { name: '字典项', exact: true }).click()
  await expect(rows.first()).toContainText('VALUE_0')
})

test('第 51 项可用键盘移到首位，也可点击移回单独一页', async ({ page }) => {
  const values = Array.from({ length: 51 }, (_, index) => `value_${index}`)
  const { drawer, rows, items } = await openItems(page, values)
  const last = items[50]!
  const moves: number[] = []
  await page.route('**/api/rpc/admin/dicts/moveItem', (route) => {
    const { json } = route.request().postDataJSON()
    expect(json).toEqual({ dictTypeId, id: last.id, position: moves.length ? 51 : 1 })
    moves.push(json.position)
    items.splice(items.indexOf(last), 1)
    items.splice(json.position - 1, 0, last)
    return route.fulfill({ json: { json: { moved: true } } })
  })
  await drawer.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(1)
  const move = drawer.getByRole('button', { name: '调整排序：VALUE_50' })
  await expect(move).toBeVisible()
  await move.press('Enter')
  const position = page.getByRole('spinbutton', { name: '目标位置（1–51）' })
  await expect(position).toHaveValue('51')
  await position.fill('52')
  await position.press('Enter')
  await expect(position).toBeVisible()
  expect(moves).toEqual([])
  await position.fill('1')
  await position.press('Enter')
  await expect(rows.first()).toContainText('VALUE_50')
  await expect(rows).toHaveCount(50)
  await expect(page.getByText('「VALUE_50」已移至第 1 位。')).toBeVisible()
  await move.click()
  await expect(position).toHaveValue('1')
  await position.fill('51')
  await page.getByRole('button', { name: '确认', exact: true }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('VALUE_50')
  expect(moves).toEqual([1, 51])
})

test('断网排序失败后恢复原顺序，重连只刷新数据', async ({ page }) => {
  const { drawer, rows } = await openItems(page)
  let writes = 0
  await page.route('**/api/rpc/admin/dicts/moveItem', (route) => {
    writes += 1
    return route.abort('internetdisconnected')
  })

  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await drawer
    .getByRole('button', { name: '调整排序：CHARLIE' })
    .dragTo(rows.nth(1), { targetPosition: { x: 60, y: 3 } })
  await expect.poll(() => writes).toBe(1)
  await expect(rows.last()).toContainText('CHARLIE')
  const refreshed = page.waitForResponse('**/api/rpc/admin/dicts/listItems')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await refreshed
  await expect(rows.last()).toContainText('CHARLIE')
  expect(writes).toBe(1)
})

test('改名已提交但响应丢失时采用服务器确认的标签', async ({ page }) => {
  const { drawer, rows, items } = await openItems(page)
  await page.route('**/api/rpc/admin/dicts/updateItem', async (route) => {
    items[0]!.label = '已保存标签'
    await route.abort('connectionreset')
  })
  await rows.first().getByRole('button', { name: '编辑字典项' }).click()
  await drawer.getByRole('textbox', { name: '标签' }).fill('已保存标签')
  const refreshed = page.waitForResponse('**/api/rpc/admin/dicts/listItems')
  await drawer.getByRole('button', { name: '保存标签' }).click()
  await refreshed
  await expect(rows.first()).toContainText('已保存标签')
})

test('只读账号可以查看多条字典项，表格隐藏写入操作', async ({ page }) => {
  const { drawer, rows } = await openItems(page, ['alpha', 'bravo'], 'member')
  await expect(rows.nth(1)).toContainText('BRAVO')
  await expect(drawer.getByRole('img', { name: /调整排序/ })).toHaveCount(0)
  await expect(drawer.getByRole('button', { name: /调整排序/ })).toHaveCount(0)
  await expect(drawer.getByRole('button', { name: /编辑字典项|删除字典项/ })).toHaveCount(0)
})
