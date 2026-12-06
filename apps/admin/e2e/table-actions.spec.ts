import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

// #region template:import-export
test('手机用户表的搜索、筛选和写操作分别排版且可以点击', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定权限验证完整工具栏')
  await page.setViewportSize({ width: 320, height: 720 })
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: [...ADMIN_PROFILE.permissions, 'import:create', 'user:write'],
        },
      },
    }),
  )
  await page.goto('/system/users')
  const search = page.getByRole('textbox', { name: /搜索姓名/ })
  const status = page.getByRole('combobox', { name: '全部状态' })
  const filter = page.getByRole('button', { name: '筛选', exact: true })
  const batchImport = page.getByRole('button', { name: '批量导入' })
  const create = page.getByRole('button', { name: '新建用户' })
  await expect(create).toBeVisible()
  const [searchBox, statusBox, filterBox, importBox, createBox] = await Promise.all(
    [search, status, filter, batchImport, create].map((control) => control.boundingBox()),
  )
  expect(searchBox!.y + searchBox!.height).toBeLessThan(statusBox!.y)
  expect(statusBox!.y).toBe(filterBox!.y)
  expect(statusBox!.x + statusBox!.width).toBeLessThan(filterBox!.x)
  expect(filterBox!.y + filterBox!.height).toBeLessThan(importBox!.y)
  expect(importBox!.y).toBe(createBox!.y)
  expect(importBox!.x + importBox!.width).toBeLessThan(createBox!.x)
  expect(searchBox!.width).toBeGreaterThanOrEqual(
    createBox!.x + createBox!.width - searchBox!.x - 1,
  )
  await status.click()
  await expect(page.getByRole('option', { name: '正常使用' })).toBeVisible()
  await page.keyboard.press('Escape')
  await filter.click()
  await expect(page.getByText('筛选条件', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await create.click()
  await expect(page.getByRole('dialog', { name: '新建用户' })).toBeVisible()
})
// #endregion template:import-export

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
  test(`用户批量操作从第二项开始显示并固定在分页上方（${mode}）`, async ({ page }) => {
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
    const batchBar = page.locator('[data-slot="list-selection-actions"]')
    const pagination = page.getByRole('navigation', { name: '分页' })
    await expect(pagination).toBeInViewport()
    const initialBar = (await batchBar.boundingBox())!
    expect(initialBar.y + initialBar.height).toBeLessThanOrEqual(
      (await pagination.boundingBox())!.y,
    )

    const last = page.getByRole('checkbox', { name: '选择用户 测试用户 20', exact: true })
    await last.scrollIntoViewIfNeeded()
    await last.click()
    await expect(page.getByText('已选 3 个用户')).toBeInViewport()
    const lastRow = (await page.getByRole('row').filter({ has: last }).boundingBox())!
    const finalBar = (await batchBar.boundingBox())!
    expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(finalBar.y)
    expect(finalBar.y).toBeLessThanOrEqual(initialBar.y)

    await last.click()
    await page.getByRole('button', { name: '清除选择' }).click()
    await expect(batchEnable).toBeHidden()
    await expect(first).not.toBeChecked()
    await expect(second).not.toBeChecked()
  })
}
