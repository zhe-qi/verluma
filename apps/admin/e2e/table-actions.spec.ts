import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

// #region template:import-export
test('用户表工具栏按容器收起批量导入，窄屏保留搜索、状态和新建入口', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定权限验证完整工具栏')
  await page.setViewportSize({ width: 1280, height: 720 })
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: [
            ...ADMIN_PROFILE.permissions,
            'export:read',
            'import:create',
            'import:read',
            'user:write',
          ],
        },
      },
    }),
  )
  await page.goto('/system/users')
  const toolbar = page.locator('[data-slot="responsive-list-toolbar"]:not([inert] *)')
  const search = toolbar.getByRole('textbox', { name: /搜索姓名/ })
  const status = toolbar.getByRole('combobox', { name: '全部状态' })
  const filter = toolbar.getByRole('button', { name: /^筛选/ })
  const display = toolbar.getByRole('button', { name: '显示设置' })
  const batchImport = toolbar.getByRole('button', { name: '批量导入' })
  const more = toolbar.getByRole('button', { name: '更多操作' })
  const create = toolbar.getByRole('button', { name: '新建用户' })

  await expect(batchImport).toBeVisible()
  await expect(more).toBeHidden()
  await expect(display).toBeVisible()
  const minimumSearchWidth = await page.evaluate(
    () => 10 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
  )
  expect((await search.boundingBox())!.width).toBeGreaterThanOrEqual(minimumSearchWidth)
  await batchImport.focus()
  await expect(batchImport).toBeFocused()
  await toolbar.evaluate((element) => {
    element.style.maxWidth = '350px'
  })
  await expect(batchImport).toBeHidden()
  await expect(more).toBeFocused()
  await more.press('Enter')
  const importItem = page.getByRole('menuitem', { name: '批量导入' })
  await expect(importItem).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  await toolbar.evaluate((element) => element.style.removeProperty('max-width'))
  await expect(batchImport).toBeFocused()

  await page.setViewportSize({ width: 320, height: 720 })
  await expect(more).toBeVisible()
  await expect(status).toBeVisible()
  const [searchBox, statusBox, filterBox, displayBox, moreBox, createBox] = await Promise.all(
    [search, status, filter, display, more, create].map((control) => control.boundingBox()),
  )
  expect(searchBox!.y).toBeCloseTo(statusBox!.y)
  expect(searchBox!.x + searchBox!.width).toBeLessThan(statusBox!.x)
  expect(searchBox!.y + searchBox!.height).toBeLessThan(filterBox!.y)
  expect(filterBox!.y).toBeCloseTo(displayBox!.y)
  expect(filterBox!.y).toBeCloseTo(moreBox!.y)
  expect(moreBox!.y).toBeCloseTo(createBox!.y)
  expect(statusBox!.x + statusBox!.width).toBeLessThanOrEqual(320)

  await status.click()
  await page.getByRole('option', { name: '正常使用' }).click()
  await expect(status).toHaveText('正常使用')
  await filter.click()
  await page.getByRole('combobox', { name: '全部部门' }).click()
  await page.getByRole('option', { name: new RegExp(ADMIN_PROFILE.department.name) }).click()
  await expect(filter).toHaveText('筛选1')
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await expect(filter).toHaveText('筛选')
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await expect(status).toHaveText('正常使用')

  await create.click()
  await expect(page.getByRole('dialog', { name: '新建用户' })).toBeVisible()
  await page.keyboard.press('Escape')
  await more.click()
  await importItem.click()
  await expect(page).toHaveURL(/system\/exports.*tab=imports/)
})
// #endregion template:import-export

test('用户状态筛选选中后重新展开仍可直接切换状态', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的状态字典验证筛选选项')
  await installMockApi(page, 'admin')
  await page.goto('/system/users')

  const status = page.getByRole('combobox', { name: '全部状态' })
  await status.click()
  await page.getByRole('option', { name: '正常使用', exact: true }).click()
  await expect(status).toHaveText('正常使用')
  await status.click()
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([
    '全部状态',
    '正常使用',
    '停用',
  ])
  await page.getByRole('option', { name: '停用', exact: true }).click()
  await expect(status).toHaveText('停用')
  await status.click()
  await page.getByRole('option', { name: '全部状态', exact: true }).click()
  await expect(status).toHaveText('全部状态')
})

test('部门筛选保留输入和删除，选中后回显部门名称', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/system/users')
  await page.getByRole('button', { name: '筛选', exact: true }).click()

  const department = page.getByRole('combobox', { name: '全部部门' })
  const { code, name } = ADMIN_PROFILE.department
  const selectedLabel = `${name}（${code}）`
  await expect(department).toHaveValue('全部部门')
  await department.click()
  await department.press('End')
  await department.press('Backspace')
  await expect(department).toHaveValue('全部部')
  await department.fill('')
  await expect(department).toHaveValue('')

  const results = page.waitForResponse((response) => {
    if (!response.url().endsWith('/api/rpc/admin/departments/list')) {
      return false
    }
    const body = response.request().postDataJSON() as { json: { keyword?: string } }
    return body.json.keyword === code
  })
  await department.pressSequentially(code)
  await results
  await expect(department).toHaveValue(code)
  await page.getByRole('option', { name: selectedLabel, exact: true }).click()
  await expect(department).toHaveValue(selectedLabel)

  await department.click()
  await department.fill('')
  await expect(department).toHaveValue('')
  await department.press('Escape')
  await expect(department).toHaveValue(selectedLabel)
})

test('窄屏横向滚动时操作列固定在右侧，并提示还有未显示的列', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 900 })
  await installMockApi(page, 'admin')
  await page.goto('/system/params')

  const table = page.locator('[data-slot="table-container"]')
  const actionHeader = table.getByRole('columnheader', { name: '操作', exact: true })
  const editButton = table
    .getByRole('row', { name: /sys\.site_name/ })
    .getByRole('button', { name: '编辑', exact: true })
  await expect(actionHeader).toBeVisible()
  await expect(editButton).toBeVisible()

  const fadeOpacity = () =>
    actionHeader.evaluate((header) => getComputedStyle(header, '::before').opacity)
  await expect.poll(fadeOpacity).toBe('1')
  expect(
    await actionHeader.evaluate((header) => getComputedStyle(header, '::before').backgroundImage),
  ).toContain('linear-gradient')

  const positions = await table.evaluate((container) => {
    const header = container.querySelector('th:last-child')!
    const cell = container.querySelector('tbody td:last-child')!
    const firstCell = container.querySelector('tbody td:first-child')!
    const right = container.getBoundingClientRect().right
    const readPosition = () => ({
      headerRight: header.getBoundingClientRect().right - right,
      cellRight: cell.getBoundingClientRect().right - right,
      firstCellLeft: firstCell.getBoundingClientRect().left,
    })
    const before = readPosition()
    container.scrollLeft = container.scrollWidth - container.clientWidth
    return { before, after: readPosition(), scrolled: container.scrollLeft }
  })

  expect(positions.scrolled).toBeGreaterThan(0)
  expect(positions.after.firstCellLeft).toBeLessThan(positions.before.firstCellLeft)
  for (const { headerRight, cellRight } of [positions.before, positions.after]) {
    expect(Math.abs(headerRight)).toBeLessThan(1)
    expect(Math.abs(cellRight)).toBeLessThan(1)
  }
  await expect.poll(fadeOpacity).toBe('0')
  await table.evaluate((container) => {
    container.scrollLeft = 0
  })
  await expect.poll(fadeOpacity).toBe('1')
  await page.setViewportSize({ width: 1600, height: 900 })
  await expect.poll(fadeOpacity).toBe('0')
  await page.setViewportSize({ width: 430, height: 900 })
  await expect.poll(fadeOpacity).toBe('1')
  await editButton.click()
  await expect(page.getByRole('dialog', { name: '编辑系统参数' })).toBeVisible()
})

for (const mode of ['card', 'page'] as const) {
  test(`已选筛选与用户批量操作共用列表底栏并避让末行（${mode}）`, async ({ page }) => {
    await page.setViewportSize({ width: mode === 'card' ? 390 : 1280, height: 720 })
    await page.addInitScript((value) => localStorage.setItem('layout_table_scroll', value), mode)
    await installMockApi(page, 'admin')
    await page.route('**/api/rpc/admin/auth/me', (route) =>
      route.fulfill({
        json: {
          json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
        },
      }),
    )
    const items = Array.from({ length: 20 }, (_, index) => ({
      ...ADMIN_PROFILE.user,
      id: `0195b4e2-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `测试用户 ${index + 1}`,
      email: null,
      username: null,
      departmentId: null,
      departmentCode: null,
      departmentName: null,
      isSuperAdmin: false,
      roleIds: [],
      roleCodes: [],
      updatedAt: ADMIN_PROFILE.user.createdAt,
    }))
    await page.route('**/api/rpc/admin/users/list', (route) =>
      route.fulfill({
        json: { json: { items, pagination: { page: 1, pageSize: 20, total: 21, totalPages: 2 } } },
      }),
    )

    await page.goto('/system/users')
    const filterBar = page.locator('[data-slot="list-filter-chips"]')
    const batchBar = page.locator('[data-slot="list-selection-actions"]')
    const pagination = page.getByRole('navigation', { name: '分页' })
    await expect(filterBar).toBeHidden()
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    await page.getByRole('combobox', { name: '全部部门' }).click()
    await page.getByRole('option', { name: new RegExp(ADMIN_PROFILE.department.name) }).click()
    await page.getByRole('button', { name: '完成', exact: true }).click()
    const removeFilter = filterBar.getByRole('button', { name: /移除筛选：部门/ })
    await expect(removeFilter).toBeInViewport()

    const first = page.getByRole('checkbox', { name: '选择用户 测试用户 1', exact: true })
    const second = page.getByRole('checkbox', { name: '选择用户 测试用户 2', exact: true })
    const batchEnable = page.getByRole('button', { name: '批量启用' })
    await expect(first).toBeEnabled()
    await expect(batchEnable).toBeHidden()
    await first.click()
    await expect(first).toBeChecked()
    await expect(batchEnable).toBeHidden()

    await second.click()
    await expect(page.getByText('已选 2 个用户')).toBeInViewport()
    await expect(batchEnable).toBeInViewport()
    await expect(removeFilter).toBeInViewport()
    await expect(pagination).toBeInViewport()
    const filterBarBox = (await filterBar.boundingBox())!
    const initialBar = (await batchBar.boundingBox())!
    expect(filterBarBox.y + filterBarBox.height).toBeLessThanOrEqual(initialBar.y)
    expect(initialBar.y + initialBar.height).toBeLessThanOrEqual(
      (await pagination.boundingBox())!.y,
    )

    const last = page.getByRole('checkbox', { name: '选择用户 测试用户 20', exact: true })
    await last.scrollIntoViewIfNeeded()
    await last.click()
    await expect(page.getByText('已选 3 个用户')).toBeInViewport()
    const lastRow = (await page.getByRole('row').filter({ has: last }).boundingBox())!
    const finalBar = (await batchBar.boundingBox())!
    expect(lastRow.y + lastRow.height).toBeLessThanOrEqual((await filterBar.boundingBox())!.y)
    expect(finalBar.y).toBeLessThanOrEqual(initialBar.y)

    await last.click()
    await page.getByRole('button', { name: '清除选择' }).click()
    await expect(batchEnable).toBeHidden()
    await expect(first).not.toBeChecked()
    await expect(second).not.toBeChecked()
    await expect(removeFilter).toBeInViewport()
    await removeFilter.click()
    await expect(filterBar).toBeHidden()
    await expect(batchBar).toBeHidden()
  })
}
