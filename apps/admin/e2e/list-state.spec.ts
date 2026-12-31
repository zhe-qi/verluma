import { expect, test, type Page } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test.beforeEach(async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '模拟接口控制刷新状态')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: [
            ...ADMIN_PROFILE.permissions,
            'user:write',
            'notice:read',
            'notice:write',
            'ai:use',
          ],
        },
      },
    }),
  )
})

test('新查询等待期间不报告旧空态，返回后显示匹配用户', async ({ page }) => {
  const first = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    const { keyword } = route.request().postDataJSON().json
    if (keyword === 'none') {
      await first.promise
      return route.fulfill({
        json: {
          json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } },
        },
      })
    }
    await gate.promise
    return route.fallback()
  })
  await page.goto('/system/users?keyword=none')
  const header = page.locator('main thead')
  const initial = await header.elementHandle()
  first.resolve()
  const empty = page.getByText('未找到匹配记录')
  await expect(empty).toBeVisible()
  await expect(header).toBeVisible()
  expect(await initial.evaluate((node) => node.isConnected)).toBe(true)
  await expect(page.locator('main tbody tr')).toHaveCount(0)
  const search = page.getByPlaceholder(/搜索姓名/)
  await search.fill('admin')
  await search.press('Enter')
  try {
    await expect(page.locator('main [aria-busy=true]')).toBeVisible()
    await expect(empty).toBeHidden()
    await expect(search).toBeFocused()
  } finally {
    gate.resolve()
  }
  await expect(page.locator('tbody')).toContainText('系统超管')
  expect(await initial.evaluate((node) => node.isConnected)).toBe(true)
})

async function createUser(page: Page) {
  await page.route('**/api/rpc/admin/users/create', (route) =>
    route.fulfill({ json: { json: { id: '0195b4e2-0000-7000-8000-000000000210' } } }),
  )
  await page.getByRole('button', { name: '新建用户' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: '姓名' }).fill('测试用户')
  await dialog.getByRole('textbox', { name: '登录账号' }).fill('new_user')
  await dialog.getByRole('button', { name: '随机生成' }).click()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()
}

for (const status of [400, 403]) {
  test('同条件刷新保留浏览，失败按状态保护旧数据 ' + status, async ({ page }) => {
    let calls = 0
    const gate = Promise.withResolvers<void>()
    await page.route('**/api/rpc/admin/users/list', async (route) => {
      calls++
      if (calls !== 2) {
        return route.fallback()
      }
      await gate.promise
      return route.fulfill({
        status,
        json: {
          json: {
            defined: false,
            status,
            code: status === 400 ? 'BAD_REQUEST' : 'FORBIDDEN',
            message: '模拟失败',
          },
        },
      })
    })
    await page.goto('/system/users')
    await expect(page.locator('tbody')).toContainText('系统超管')
    await createUser(page)
    const rows = page.locator('tbody')
    try {
      await expect.poll(() => calls).toBe(2)
      await expect(rows.getByRole('button', { name: '编辑', exact: true })).toHaveCSS(
        'pointer-events',
        'auto',
      )
    } finally {
      gate.resolve()
    }
    const retry = page.getByRole('button', {
      name: status === 403 ? '重试' : '重新加载',
      exact: true,
    })
    await expect(retry).toBeVisible()
    if (status === 403) {
      await expect(rows).toHaveCount(0)
    } else {
      await expect(rows).toContainText('系统超管')
      await expect(page.locator('[inert] tbody')).toBeVisible()
      await expect(page.getByText(/刷新失败/)).toBeVisible()
    }
    await retry.click()
    await expect(retry).toBeHidden()
    await expect(rows.getByRole('button', { name: '编辑', exact: true })).toBeVisible()
  })
}

test('设为默认只影响下次进入，当前视图与查询保持一致', async ({ page }) => {
  await page.addInitScript((id) => {
    const key = 'admin.saved-views.v1:' + id + ':users'
    if (localStorage.getItem(key)) {
      return
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        views: [
          { name: '停用用户', status: 'disabled', display: { hiddenColumns: ['createdAt'] } },
        ],
      }),
    )
  }, ADMIN_PROFILE.user.id)
  const statuses: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/users/list')) {
      statuses.push(request.postDataJSON().json.status ?? 'all')
    }
  })
  await page.goto('/system/users')
  await page.getByRole('button', { name: '显示设置', exact: true }).click()
  await page.getByText('已保存视图', { exact: true }).click()
  await page.getByLabel('视图操作：停用用户').click()
  await page.getByText('设为默认', { exact: true }).click()
  await expect(page.getByText('普通视图', { exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveText('全部状态')
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toBeVisible()
  expect(statuses).toEqual(['all'])
  await page.reload()
  await expect.poll(() => statuses).toEqual(['all', 'disabled'])
  await expect(page.locator('tbody')).toContainText('系统超管')
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toHaveCount(0)
  await page.goto('/system/users?status=active')
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toBeVisible()
  expect(statuses.at(-1)).toBe('active')
})

test('删除已选公告只移除对应选择，取消其余勾选后底栏消失', async ({ page }) => {
  let items = [1, 2].map((i) => ({
    id: '0195b4e2-0000-7000-8000-00000000040' + i,
    title: '草稿' + i,
    status: 'draft',
    noticeType: 'announcement',
    targetScope: 'all',
    targetDepartmentIds: [],
    targetRoleIds: [],
    isPinned: false,
    publishedAt: null,
    publisherId: null,
    publisherName: null,
    readCount: 0,
    createdAt: ADMIN_PROFILE.user.createdAt,
    updatedAt: ADMIN_PROFILE.user.createdAt,
  }))
  await page.route('**/api/rpc/admin/notices/list', (route) =>
    route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 } },
      },
    }),
  )
  await page.route('**/api/rpc/admin/notices/remove', (route) => {
    items = items.filter((item) => item.id !== route.request().postDataJSON().json.id)
    return route.fulfill({ json: { json: { success: true } } })
  })
  await page.goto('/system/notices')
  const first = page.getByRole('row', { name: /草稿1/ })
  const second = page.getByRole('checkbox', { name: '选择公告 草稿2' })
  await first.getByRole('checkbox').click()
  await second.click()
  await first.getByLabel('更多操作').click()
  await page.getByRole('menuitem', { name: '删除' }).click()
  await page.getByRole('alertdialog').getByText('确认删除', { exact: true }).click()
  await expect(first).toHaveCount(0)
  await expect(second).toBeChecked()
  await expect(page.getByText('已选 1 条公告，其他页 0 条')).toBeVisible()
  await second.click()
  await expect(page.locator('[data-slot=list-selection-actions]')).toHaveCount(0)
})

for (const mode of ['card', 'page'] as const) {
  test(`刷新失败时表头不移动，吸底栏换行后仍避让末行（${mode}）`, async ({ page }) => {
    await page.setViewportSize({ width: mode === 'card' ? 390 : 1280, height: 720 })
    await page.addInitScript((value) => localStorage.setItem('layout_table_scroll', value), mode)
    const items = Array.from({ length: 20 }, (_, i) => ({
      ...ADMIN_PROFILE.user,
      id: '0195b4e2-0000-7000-8000-000000000' + (300 + i),
      name: '用户' + i,
      isSuperAdmin: false,
      roleIds: [],
      departmentIds: [],
      memberships: [],
      roleBindings: [],
      roleCodes: [],
    }))
    await page.route('**/api/rpc/admin/users/list', (route) =>
      route.fulfill({
        json: { json: { items, pagination: { page: 1, pageSize: 20, total: 21, totalPages: 2 } } },
      }),
    )
    await page.goto('/system/users?departmentId=' + ADMIN_PROFILE.department.id)
    await page.locator('tbody').getByRole('checkbox').first().click()
    const header = page.locator('thead')
    const top = (await header.boundingBox())!.y
    await page.route(
      '**/api/rpc/admin/users/list',
      (route) =>
        route.fulfill({
          status: 400,
          json: { json: { defined: false, status: 400, code: 'BAD_REQUEST', message: '模拟失败' } },
        }),
      { times: 1 },
    )
    await createUser(page)
    const retry = page.getByRole('button', { name: '重新加载' })
    await expect(retry).toBeInViewport({ ratio: 1 })
    expect((await header.boundingBox())!.y).toBeCloseTo(top, 0)
    const batch = page.locator('[data-slot=list-selection-actions]')
    await expect(batch).toHaveAttribute('inert', '')
    const footer = page.locator('[data-slot=list-context-footer]')
    await expect(footer.getByRole('alert')).toContainText('刷新失败')
    await expect(footer.getByRole('navigation', { name: '分页' })).toBeVisible()
    await page.locator('[data-slot=list-table-rows]').evaluate((rows, card) => {
      const scroll = card ? rows : document.scrollingElement!
      scroll.scrollTop = scroll.scrollHeight
    }, mode === 'card')
    const last = page.locator('tbody tr').last()
    await expect(last).toBeInViewport()
    const box = (await last.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual((await footer.boundingBox())!.y + 1)
    await retry.click()
    await expect(retry).toBeHidden()
    await expect(batch).not.toHaveAttribute('inert', '')
  })
}
