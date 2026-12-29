import { expect, test, type Page } from '@playwright/test'

import { isPermission } from '@verluma/contract/permissions'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

const withDepartments = isPermission('department:read')

test('用户表工具栏按容器收起批量导入，窄屏保留搜索、状态和新建入口', async ({ page }) => {
  test.skip(
    !isPermission('import:create') || Boolean(process.env.E2E_BASE_URL),
    '使用固定权限验证完整工具栏',
  )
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
  const [searchBox, statusBox, displayBox, moreBox, createBox] = await Promise.all(
    [search, status, display, more, create].map((control) => control.boundingBox()),
  )
  expect(searchBox!.y).toBeCloseTo(statusBox!.y)
  expect(searchBox!.x + searchBox!.width).toBeLessThan(statusBox!.x)
  expect(searchBox!.y + searchBox!.height).toBeLessThan(displayBox!.y)
  if (withDepartments) {
    const filterBox = await filter.boundingBox()
    expect(filterBox!.y).toBeCloseTo(displayBox!.y)
  }
  expect(displayBox!.y).toBeCloseTo(moreBox!.y)
  expect(moreBox!.y).toBeCloseTo(createBox!.y)
  expect(statusBox!.x + statusBox!.width).toBeLessThanOrEqual(320)

  await status.click()
  await page.getByRole('option', { name: '正常使用' }).click()
  await expect(status).toHaveText('正常使用')
  if (withDepartments) {
    await filter.click()
    await page.getByRole('combobox', { name: '全部部门' }).click()
    await page.getByRole('option', { name: new RegExp(ADMIN_PROFILE.department.name) }).click()
    await expect(filter).toHaveText('筛选1')
    await page.getByRole('button', { name: '清空', exact: true }).click()
    await expect(filter).toHaveText('筛选')
    await page.getByRole('button', { name: '完成', exact: true }).click()
  } else {
    await expect(filter).toHaveCount(0)
  }
  await expect(status).toHaveText('正常使用')

  await create.click()
  await expect(page.getByRole('dialog', { name: '新建用户' })).toBeVisible()
  await page.keyboard.press('Escape')
  await more.click()
  await importItem.click()
  await expect(page.getByRole('dialog', { name: '批量导入' })).toBeVisible()
  await expect(page).toHaveURL(/system\/users/)
})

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
  if (!withDepartments) {
    await expect(page.getByRole('combobox', { name: '全部状态' })).toBeVisible()
    await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: '全部部门' })).toHaveCount(0)
    return
  }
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

test('窄屏固定操作列默认显示滚动阴影，可在设置中改用分隔线', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 900 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await installMockApi(page, 'admin')
  await page.goto('/system/params')

  const table = page.locator('[data-slot="table-container"]:not([role="status"] *)')
  const actionHeader = table.getByRole('columnheader', { name: '操作', exact: true })
  const editButton = table
    .getByRole('row', { name: /sys\.site_name/ })
    .getByRole('button', { name: '编辑', exact: true })
  await expect(actionHeader).toBeVisible()
  await expect(editButton).toBeVisible()

  const shadowOpacity = () =>
    actionHeader.evaluate((header) => getComputedStyle(header, '::before').opacity)
  await expect.poll(shadowOpacity).toBe('1')
  expect(
    await actionHeader.evaluate((header) => getComputedStyle(header, '::before').boxShadow),
  ).toContain('-10px 0px 8px -8px inset')
  expect(
    await actionHeader.evaluate((header) => getComputedStyle(header, '::before').backgroundImage),
  ).toBe('none')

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
  await expect.poll(shadowOpacity).toBe('0')
  await table.evaluate((container) => {
    container.scrollLeft = 0
  })
  await expect.poll(shadowOpacity).toBe('1')
  await page.setViewportSize({ width: 1600, height: 900 })
  await expect.poll(shadowOpacity).toBe('0')

  await page.locator('[data-sidebar="footer"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '数据表格', exact: true }).click()
  const scrollShadow = settings.getByRole('button', { name: '滚动阴影', exact: true })
  await expect(scrollShadow).toHaveAttribute('aria-pressed', 'true')
  const divider = settings.getByRole('button', { name: '分隔线', exact: true })
  await divider.click()
  await expect(divider).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: '关闭', exact: true }).click()

  const expectDivider = async () => {
    const styles = await actionHeader.evaluate((header) => ({
      borderWidth: getComputedStyle(header).borderInlineStartWidth,
      borderColor: getComputedStyle(header).borderInlineStartColor,
      shadow: getComputedStyle(header, '::before').boxShadow,
    }))
    expect(styles.borderWidth).toBe('1px')
    expect(styles.borderColor).not.toBe('rgba(0, 0, 0, 0)')
    expect(styles.shadow).toBe('none')
  }
  await expectDivider()
  await page.setViewportSize({ width: 430, height: 900 })
  await page.reload()
  await expect(actionHeader).toBeVisible()
  await expectDivider()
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
      departmentIds: [],
      memberships: [],
      roleBindings: [],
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
    const removeFilter = filterBar.getByRole('button', { name: /移除筛选：部门/ })
    if (withDepartments) {
      await page.getByRole('button', { name: '筛选', exact: true }).click()
      await page.getByRole('combobox', { name: '全部部门' }).click()
      await page.getByRole('option', { name: new RegExp(ADMIN_PROFILE.department.name) }).click()
      await page.getByRole('button', { name: '完成', exact: true }).click()
      await expect(removeFilter).toBeInViewport()
    }

    const first = page.getByRole('checkbox', { name: '选择用户 测试用户 1', exact: true })
    const second = page.getByRole('checkbox', { name: '选择用户 测试用户 2', exact: true })
    const batchEnable = page.getByRole('button', { name: '批量启用' })
    await expect(first).toBeEnabled()
    await expect(batchEnable).toBeHidden()
    await first.click()
    await expect(first).toBeChecked()
    await expect(batchEnable).toBeInViewport()
    await expect(page.getByRole('checkbox', { name: '全选当前页可操作用户' })).toHaveAttribute(
      'aria-checked',
      'mixed',
    )
    await expect(page.getByText('已选 1 个用户')).toBeInViewport()

    await second.click()
    await expect(page.getByText('已选 2 个用户')).toBeInViewport()
    await expect(batchEnable).toBeInViewport()
    await expect(pagination).toBeInViewport()
    const initialBar = (await batchBar.boundingBox())!
    if (withDepartments) {
      await expect(removeFilter).toBeInViewport()
      const filterBarBox = (await filterBar.boundingBox())!
      expect(filterBarBox.y + filterBarBox.height).toBeLessThanOrEqual(initialBar.y)
    } else {
      await expect(filterBar).toBeHidden()
    }
    expect(initialBar.y + initialBar.height).toBeLessThanOrEqual(
      (await pagination.boundingBox())!.y,
    )

    const last = page.getByRole('checkbox', { name: '选择用户 测试用户 20', exact: true })
    await last.scrollIntoViewIfNeeded()
    await last.click()
    await expect(page.getByText('已选 3 个用户')).toBeInViewport()
    const lastRow = (await page.getByRole('row').filter({ has: last }).boundingBox())!
    const finalBar = (await batchBar.boundingBox())!
    const footer = withDepartments ? filterBar : batchBar
    expect(lastRow.y + lastRow.height).toBeLessThanOrEqual((await footer.boundingBox())!.y)
    expect(finalBar.y).toBeLessThanOrEqual(initialBar.y)

    await last.click()
    await page.getByRole('button', { name: '清除选择' }).click()
    await expect(batchEnable).toBeHidden()
    await expect(first).not.toBeChecked()
    await expect(second).not.toBeChecked()
    if (withDepartments) {
      await expect(removeFilter).toBeInViewport()
      await removeFilter.click()
    }
    await expect(filterBar).toBeHidden()
    await expect(batchBar).toBeHidden()
  })
}

async function mockPermissions(page: Page, permissions: string[]) {
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ json: { json: { ...ADMIN_PROFILE, permissions } } }),
  )
}

test.describe('用户导入导出与任务中心', () => {
  test.beforeEach(() => {
    test.skip(
      !isPermission('import:create') || Boolean(process.env.E2E_BASE_URL),
      '使用导入导出模块和模拟会话',
    )
  })

  test('上传中止后可重选同名文件，预检已提交后关闭不会撤销任务', async ({ page }) => {
    await mockPermissions(page, ['user:read', 'user:write', 'import:create', 'import:read'])
    let attempts = 0
    let preflights = 0
    const pending = Promise.withResolvers<void>()
    const accepted = Promise.withResolvers<void>()
    await page.route('**/api/rpc/admin/imports/presignUpload', (route) =>
      route.fulfill({
        json: {
          json: {
            method: 'PUT',
            headers: {},
            uploadUrl: new URL('/mock-import-upload', route.request().url()).href,
            objectKey: 'imports/test.csv',
          },
        },
      }),
    )
    await page.route('**/mock-import-upload', async (route) => {
      if (++attempts === 1) {
        await pending.promise
      }
      return route.fulfill({ status: 200 })
    })
    await page.route('**/api/rpc/admin/imports/preflight', async (route) => {
      preflights += 1
      await accepted.promise
      return route.fulfill({ status: 202, json: { json: { id: ADMIN_PROFILE.user.id } } })
    })
    await page.goto('/system/users')
    await page.getByRole('button', { name: '批量导入' }).click()
    const dialog = page.getByRole('dialog', { name: '批量导入' })
    const choose = () =>
      dialog.locator('input[type=file]').setInputFiles({
        name: 'users.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('fixture'),
      })
    try {
      await choose()
      await expect.poll(() => attempts).toBe(1)
      await dialog.getByRole('button', { name: '取消上传' }).click({ timeout: 3000 })
      await expect(dialog.locator('input[type=file]')).toBeEnabled()
      pending.resolve()
      expect(preflights).toBe(0)
      await choose()
      await expect.poll(() => preflights).toBe(1)
      await expect(dialog.getByRole('button', { name: '取消上传' })).toHaveCount(0)
      await dialog.getByRole('button', { name: '关闭', exact: true }).last().click()
      await expect(dialog).toBeHidden()
      expect(attempts).toBe(2)
    } finally {
      pending.resolve()
      accepted.resolve()
    }
  })

  test('上传后异步预检并分页查错，确认只提交任务 ID、预检版本和通过数量', async ({ page }) => {
    await mockPermissions(page, ['user:read', 'user:write', 'import:create', 'import:read'])
    const sourceObjectKey = 'imports/sources/test.csv'
    const validationId = '0195b4e2-0000-7000-8000-000000000301'
    const endpoint = '**/api/rpc/admin/imports/'
    let uploads = 0
    let submissions = 0
    await page.route(endpoint + 'presignUpload', (route) => {
      uploads += 1
      return route.fulfill({
        json: {
          json: {
            objectKey: sourceObjectKey,
            uploadUrl: 'http://localhost:4173/mock-import-upload',
            method: 'PUT',
            headers: {},
          },
        },
      })
    })
    await page.route('**/mock-import-upload', (route) => route.fulfill({ status: 200 }))
    const id = '0195b4e2-0000-7000-8000-000000000300'
    const job = {
      id,
      ownerId: ADMIN_PROFILE.user.id,
      originalFilename: 'users.csv',
      jobType: 'users',
      stage: 'preflight',
      status: 'running',
      reportStatus: 'none',
      totalRows: null,
      validatedRows: null,
      successRows: null,
      failedRows: null,
      validationId: null,
    }
    await page.route(endpoint + 'preflight', (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        jobType: 'users',
        sourceObjectKey,
        originalFilename: 'users.csv',
      })
      return route.fulfill({ status: 202, json: { json: job } })
    })
    let checks = 0
    await page.route(endpoint + 'getById', (route) => {
      expect(route.request().postDataJSON().json).toEqual({ id })
      return route.fulfill({
        json: {
          json:
            ++checks === 1
              ? job
              : {
                  ...job,
                  stage: 'confirmation',
                  status: 'pending',
                  validationId,
                  totalRows: 12,
                  validatedRows: 1,
                  failedRows: 11,
                },
        },
      })
    })
    await page.route(endpoint + 'issues', (route) => {
      const { page } = route.request().postDataJSON().json
      expect(route.request().postDataJSON().json).toEqual({ id, page, pageSize: 10 })
      const items = Array.from({ length: page === 1 ? 10 : 1 }, (_, i) => ({
        sheet: 'CSV',
        ordinal: (page - 1) * 10 + i + 1,
        rowNumber: (page - 1) * 10 + i + 4,
        field: page === 1 ? 'email' : null,
        reason: page === 1 ? '邮箱格式不正确' : '列数不符',
        code: 'ROW_INVALID',
      }))
      return route.fulfill({
        json: { json: { items, pagination: { page, pageSize: 10, total: 11, totalPages: 2 } } },
      })
    })
    await page.route(endpoint + 'confirm', (route) => {
      submissions += 1
      return route.fulfill({ status: 202, json: { json: { ...job, stage: 'commit' } } })
    })

    await page.goto('/system/users')
    await page.getByRole('button', { name: '批量导入' }).click()
    const dialog = page.getByRole('dialog', { name: '批量导入' })
    const dropzone = dialog.locator('[data-slot="file-dropzone"]')
    const chooseFile = dropzone.getByRole('button', { name: '拖拽文件到这里，或点击选择' })
    await expect(chooseFile).toBeVisible()
    expect((await chooseFile.boundingBox())!.height).toBeGreaterThan(96)
    await expect(dialog.getByRole('button', { name: '上传并校验' })).toHaveCount(0)
    const picker = page.waitForEvent('filechooser')
    await chooseFile.press('Enter')
    await (
      await picker
    ).setFiles({ name: 'empty.csv', mimeType: 'text/csv', buffer: Buffer.alloc(0) })
    await expect(dialog.getByText('所选文件为空，请选择有内容的文件。')).toBeVisible()
    await expect(dialog.getByRole('button', { name: '确认导入' })).toBeDisabled()
    expect(uploads).toBe(0)

    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['fixture'], 'users.csv', { type: 'text/csv' }))
      transfer.items.add(new File(['fixture'], 'another.csv', { type: 'text/csv' }))
      return transfer
    })
    await dropzone.dispatchEvent('drop', { dataTransfer: files })
    await expect(dialog.getByText('一次只能上传一个文件。')).toBeVisible()
    await expect(dialog.getByRole('button', { name: '确认导入' })).toBeDisabled()
    expect(uploads).toBe(0)

    await files.evaluate((transfer) => transfer.items.remove(1))
    await dropzone.dispatchEvent('dragover', { dataTransfer: files })
    await expect(dropzone.getByRole('button')).toHaveAttribute('data-dragging', '')
    await dropzone.dispatchEvent('drop', { dataTransfer: files })
    await expect(dialog.getByText('users.csv')).toBeVisible()
    await expect(dialog.getByText('预检中')).toBeVisible()
    await expect(dialog.getByRole('button', { name: '确认导入' })).toHaveCount(0)
    await expect(
      dialog.getByRole('row', { name: 'CSV 4 邮箱 邮箱格式不正确', exact: true }),
    ).toBeVisible()
    await dialog.getByRole('button', { name: '下一页' }).click()
    await expect(dialog.getByRole('row', { name: 'CSV 14 — 列数不符' })).toBeVisible()
    expect(uploads).toBe(1)
    expect(submissions).toBe(0)
    const request = page.waitForRequest('**/api/rpc/admin/imports/confirm')
    await dialog.getByRole('button', { name: '仅导入通过的 1 行' }).click()
    expect((await request).postDataJSON().json).toEqual({
      id,
      validationId,
      confirmedRows: 1,
    })
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/\/system\/users$/)
  })

  for (const read of [false, true]) {
    test(
      read ? '需送审却没有发起权限时先提示' : '只有创建权限时不能提交无法领取的导出任务',
      async ({ page }) => {
        test.skip(read && !isPermission('approval:start'), '需要审批模块')
        await mockPermissions(page, [
          'user:read',
          'export:create',
          ...(read ? ['export:read'] : []),
        ])
        await page.route('**/api/rpc/admin/exports/list', (route) =>
          route.fulfill({
            json: {
              json: {
                fullUsersApprovalRequired: true,
                items: [],
                pagination: { total: 0, page: 1, pageSize: 1, totalPages: 0 },
              },
            },
          }),
        )
        await page.goto('/system/users')
        await page.getByRole('button', { name: '导出', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '导出用户' })
        await expect(dialog.getByRole('alert')).toContainText(
          read ? '发起和查看审批' : '查看导出任务',
        )
        await expect(dialog.getByRole('button', { name: '确认导出' })).toBeDisabled()
      },
    )
  }

  test('导出按最新筛选统计预计条数，复用显示列并允许本次调整', async ({ page }) => {
    await mockPermissions(page, [
      ...ADMIN_PROFILE.permissions,
      'export:create',
      'export:read',
      'user:write',
    ])
    await page.route('**/api/rpc/admin/exports/createUsers', (route) =>
      route.fulfill({ json: { json: {} } }),
    )
    await page.route('**/api/rpc/admin/users/list', (route) => {
      if (route.request().postDataJSON().json.pageSize !== 1) {
        return route.fallback()
      }
      return route.fulfill({
        json: {
          json: {
            items: [],
            pagination: { page: 1, pageSize: 1, total: 42, totalPages: 42 },
          },
        },
      })
    })
    await page.goto('/system/users')
    const toolbar = page.locator('[data-slot="responsive-list-toolbar"]:not([inert] *)')
    const exportUsers = toolbar.getByRole('button', { name: '导出', exact: true })
    const create = toolbar.getByRole('button', { name: '新建用户' })
    await expect(exportUsers).toBeVisible()
    const expectActionSpacing = async (width: number) => {
      await page.setViewportSize({ width, height: 720 })
      const [exportBox, createBox] = await Promise.all([
        exportUsers.boundingBox(),
        create.boundingBox(),
      ])
      expect(createBox!.y).toBeCloseTo(exportBox!.y)
      expect(createBox!.x - (exportBox!.x + exportBox!.width)).toBeGreaterThan(0)
      expect(createBox!.x + createBox!.width).toBeLessThanOrEqual(width)
    }
    await expectActionSpacing(1280)
    await expectActionSpacing(320)
    await page.setViewportSize({ width: 1280, height: 720 })
    await toolbar.getByRole('button', { name: '显示设置' }).click()
    const display = page.getByRole('dialog', { name: '显示设置' })
    await display.getByRole('checkbox', { name: '创建时间' }).uncheck()
    await page.keyboard.press('Escape')
    await expect(display).toBeHidden()
    await page.getByRole('combobox', { name: '全部状态' }).click()
    await page.getByRole('option', { name: '正常使用' }).click()
    const filter = page.getByRole('button', { name: '筛选', exact: true })
    if (withDepartments) {
      await filter.click()
      await page.getByRole('combobox', { name: '全部部门' }).click()
      await page.getByRole('option', { name: new RegExp(ADMIN_PROFILE.department.name) }).click()
      await page.getByRole('button', { name: '完成', exact: true }).click()
    } else {
      await expect(filter).toHaveCount(0)
    }
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 100))
    await page.getByRole('textbox', { name: /搜索姓名/ }).fill('新关键词')
    const countRequest = page.waitForRequest(
      (request) =>
        request.url().endsWith('/admin/users/list') && request.postDataJSON().json.pageSize === 1,
    )
    // 显式触发点击，不依赖失焦或 250ms 定时器已经把关键词提交给列表。
    await page.getByRole('button', { name: '导出', exact: true }).dispatchEvent('click')
    await page.clock.resume()
    const dialog = page.getByRole('dialog', { name: '导出用户' })
    await expect(dialog.getByText('新关键词')).toBeVisible()
    await expect(dialog.getByRole('status')).toContainText('预计导出 42 条')
    const filters = {
      keyword: '新关键词',
      status: 'active',
      ...(withDepartments && { departmentId: ADMIN_PROFILE.department.id }),
    }
    const counted = (await countRequest).postDataJSON().json
    expect(counted).toMatchObject(filters)
    expect(counted.departmentId).toBe(withDepartments ? ADMIN_PROFILE.department.id : undefined)
    const email = dialog.getByRole('checkbox', { name: '邮箱' })
    const createdAt = dialog.getByRole('checkbox', { name: '创建时间' })
    const xlsx = dialog.getByRole('radio', { name: 'XLSX' })
    await expect(xlsx).toBeChecked()
    await page.setViewportSize({ width: 320, height: 640 })
    await xlsx.press('ArrowRight')
    await expect(dialog.getByRole('radio', { name: 'CSV' })).toBeChecked()
    await expect(dialog.getByRole('button', { name: '确认导出' })).toBeInViewport()
    await expect(email).toBeChecked()
    await expect(createdAt).not.toBeChecked()
    await createdAt.click()
    await dialog.getByRole('button', { name: '恢复显示列' }).click()
    await expect(createdAt).not.toBeChecked()
    await email.click()
    const request = page.waitForRequest('**/api/rpc/admin/exports/createUsers')
    await dialog.getByRole('button', { name: '确认导出' }).click()
    expect((await request).postDataJSON().json).toEqual({
      filters,
      columns: ['name', 'username', 'status'],
      format: 'csv',
    })
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: '导出', exact: true }).click()
    await expect(email).toBeChecked()
    await expect(createdAt).not.toBeChecked()
    await expect(xlsx).toBeChecked()
  })

  test('跨页全量导出由服务器核定配额，展示条数和审批说明', async ({ page }) => {
    await mockPermissions(page, [
      ...ADMIN_PROFILE.permissions,
      'export:create',
      'export:read',
      'approval:start',
      'approval:read',
    ])
    await page.route('**/api/rpc/admin/users/list', (route) => {
      if (route.request().postDataJSON().json.pageSize !== 1) {
        return route.fallback()
      }
      return route.fulfill({
        json: {
          json: {
            items: [],
            pagination: { page: 1, pageSize: 1, total: 5001, totalPages: 5001 },
          },
        },
      })
    })
    await page.goto('/system/users')
    await page.getByRole('button', { name: '导出', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '导出用户' })
    await expect(dialog.getByRole('status')).toContainText('预计导出 5,001 条')
    await expect(dialog.getByRole('status')).toContainText('实际导出条数以任务详情为准。')
    await expect(dialog.getByRole('status')).toContainText('如需审批，请在快照就绪后发起申请。')
    await expect(dialog.getByText('权限内全部用户（跨页）')).toBeVisible()
    await expect(dialog.getByText('全部部门')).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: '确认导出' })).toBeEnabled()
    await page.route('**/api/rpc/admin/exports/createUsers', (route) =>
      route.fulfill({
        status: 202,
        json: { json: { id: '0195b4e2-0000-7000-8000-000000000301', stage: 'prepare' } },
      }),
    )
    const submitted = page.waitForRequest('**/api/rpc/admin/exports/createUsers')
    await dialog.getByRole('button', { name: '确认导出' }).click()
    expect((await submitted).postDataJSON().json.filters).toEqual({})
  })

  for (const allowed of [true, false]) {
    test(
      allowed ? '上传窗口关闭后可从任务中心继续确认预检' : '失去写权限后任务中心仅可查看预检结果',
      async ({ page }) => {
        await mockPermissions(
          page,
          allowed ? ['import:read', 'import:create', 'user:write', 'user:read'] : ['import:read'],
        )
        const job = {
          id: '0195b4e2-0000-7000-8000-000000000311',
          ownerId: ADMIN_PROFILE.user.id,
          jobType: 'users',
          status: 'pending',
          stage: 'confirmation',
          reportStatus: 'none',
          originalFilename: 'reopen.csv',
          totalRows: 1,
          validatedRows: 1,
          validationId: '0195b4e2-0000-7000-8000-000000000312',
          failedRows: 0,
          successRows: null,
          createdAt: ADMIN_PROFILE.user.createdAt,
        }
        const endpoint = '**/api/rpc/admin/imports/'
        await page.route(endpoint + 'list', (route) =>
          route.fulfill({
            json: {
              json: {
                items: [job],
                pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
              },
            },
          }),
        )
        await page.route(endpoint + 'getById', (route) => route.fulfill({ json: { json: job } }))
        await page.route(endpoint + 'confirm', (route) =>
          route.fulfill({ status: 202, json: { json: { ...job, stage: 'commit' } } }),
        )
        await page.goto('/system/exports?tab=imports')
        await page.getByRole('button', { name: '导入任务详情' }).click()
        const dialog = page.getByRole('dialog', { name: '导入任务详情' })
        await expect(dialog.getByText('共 1 行，通过 1 行，错误 0 行。')).toBeVisible()
        const confirm = dialog.getByRole('button', { name: '确认导入' })
        if (!allowed) {
          await expect(confirm).toHaveCount(0)
          await expect(dialog.getByRole('button', { name: '取消任务' })).toHaveCount(0)
          return
        }
        const request = page.waitForRequest(endpoint + 'confirm')
        await confirm.click()
        expect((await request).postDataJSON().json).toEqual({
          id: job.id,
          validationId: job.validationId,
          confirmedRows: 1,
        })
        await expect(dialog).toHaveCount(0)
      },
    )
  }

  for (const tab of ['imports', 'exports']) {
    const label = tab === 'imports' ? '导入任务' : '导出任务'
    test(`通知直达不在当前列表的${label}，关闭后保留标签`, async ({ page }) => {
      await mockPermissions(page, ['import:read', 'export:read'])
      const id = '0195b4e2-0000-7000-8000-000000000319'
      const endpoint = `**/api/rpc/admin/${tab}/`
      await page.route(endpoint + 'list', (route) =>
        route.fulfill({
          json: {
            json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } },
          },
        }),
      )
      await page.route(endpoint + 'getById', (route) => {
        expect(route.request().postDataJSON().json).toEqual({ id })
        return route.fulfill({
          json: {
            json: {
              id,
              ownerId: ADMIN_PROFILE.user.id,
              jobType: 'users',
              status: 'failed',
              stage: 'done',
              format: 'csv',
              errorMessage: '文件处理失败',
              reportStatus: 'succeeded',
              errorResourceId: '0195b4e2-0000-7000-8000-000000000303',
              originalFilename: 'users.csv',
              validatedRows: null,
              successRows: null,
              totalRows: null,
            },
          },
        })
      })
      const message = {
        id: '0195b4e2-0000-7000-8000-000000000320',
        title: label + '处理结束',
        category: tab === 'imports' ? 'import' : 'export',
        content: '文件处理失败',
        createdAt: ADMIN_PROFILE.user.createdAt,
        readAt: ADMIN_PROFILE.user.createdAt,
        actionUrl: `/system/exports?tab=${tab}&id=${id}`,
      }
      await page.route('**/api/rpc/admin/notifications/list', (route) =>
        route.fulfill({
          json: {
            json: {
              items: [message],
              pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
            },
          },
        }),
      )
      await page.goto('/system/exports?tab=exports')
      await page.getByRole('button', { name: '消息中心' }).click()
      await page.getByText(message.title).click()
      const dialog = page.getByRole('dialog', { name: label + '详情' })
      await expect(dialog.getByText('文件处理失败')).toBeVisible()
      if (tab === 'imports') {
        await expect(dialog.getByRole('button', { name: '下载失败行 XLSX' })).toBeEnabled()
      }
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(page).toHaveURL(`/system/exports?tab=${tab}`)
      await expect(page.getByRole('tab', { name: label })).toHaveAttribute('aria-selected', 'true')
    })
  }

  test('仅有导入读权限时从导航进入导入任务并下载错误报告', async ({ page }) => {
    await mockPermissions(page, ['import:read'])
    const account = ADMIN_PROFILE.user
    const exportRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/admin/exports/')) {
        exportRequests.push(request.url())
      }
    })
    const job = {
      id: '0195b4e2-0000-7000-8000-000000000302',
      ownerId: account.id,
      jobType: 'users',
      status: 'partial_failed',
      stage: 'done',
      reportStatus: 'succeeded',
      originalFilename: 'users.csv',
      totalRows: 2,
      validatedRows: 1,
      failedRows: 1,
      successRows: 1,
      createdAt: account.createdAt,
      completedAt: account.createdAt,
      errorResourceId: '0195b4e2-0000-7000-8000-000000000303',
    }
    await page.route('**/api/rpc/admin/imports/list', (route) =>
      route.fulfill({
        json: {
          json: { items: [job], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 } },
        },
      }),
    )
    await page.route('**/api/rpc/admin/imports/presignErrorReportDownload', (route) =>
      route.fulfill({ json: { json: { downloadUrl: 'data:text/plain,report' } } }),
    )
    await page.goto(`/system/exports?tab=exports&id=${job.id}`)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(
      page
        .getByRole('link', { name: '任务中心' })
        .and(page.locator('[data-slot="sidebar-menu-button"]')),
    ).toBeVisible()
    await expect(page.getByRole('tab', { name: '导入任务' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(page.getByRole('tab', { name: '导出任务' })).toHaveCount(0)
    await expect(page.getByText('重传前请补全初始密码。')).toBeVisible()
    const request = page.waitForRequest('**/api/rpc/admin/imports/presignErrorReportDownload')
    await page.getByRole('button', { name: '下载失败行 XLSX' }).click()
    expect((await request).postDataJSON().json).toEqual({ id: job.id })
    expect(exportRequests).toEqual([])
  })

  test('任务发起人在导出详情直接送审，提交成功后不可重复送审', async ({ page }) => {
    test.skip(!isPermission('approval:start'), '未安装审批模块')
    await mockPermissions(page, [
      'user:read',
      'export:read',
      'export:create',
      'approval:start',
      'approval:read',
    ])
    const id = '0195b4e2-0000-7000-8000-000000000313'
    let approvalId: string | null = null
    const task = () => ({
      id,
      ownerId: ADMIN_PROFILE.user.id,
      jobType: 'users',
      stage: 'approval',
      status: 'pending',
      createdAt: ADMIN_PROFILE.user.createdAt,
      deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      approvalId,
      format: 'xlsx',
      rowCount: 5012,
      resourceId: null,
      filters: {},
      columns: ['username', 'name'],
    })
    await page.route('**/api/rpc/admin/exports/list', (route) =>
      route.fulfill({
        json: {
          json: { items: [task()], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 } },
        },
      }),
    )
    await page.route('**/api/rpc/admin/exports/getById', (route) =>
      route.fulfill({ json: { json: task() } }),
    )
    await page.route('**/api/rpc/admin/approvals/start', (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        businessType: 'export.users.full',
        businessId: id,
      })
      approvalId = '0195b4e2-0000-7000-8000-000000000314'
      return route.fulfill({ json: { json: { id: approvalId } } })
    })
    await page.goto('/system/exports')
    await expect(page.getByRole('row', { name: /待审批/ })).toBeVisible()
    await page.getByRole('button', { name: '导出任务详情' }).click()
    const dialog = page.getByRole('dialog', { name: '导出任务详情' })
    await expect(dialog.getByText(id)).toBeVisible()
    await expect(dialog.getByText(/导出内容已固定/)).toBeVisible()
    const submit = dialog.getByRole('button', { name: '提交审批' })
    await submit.click()
    await expect(dialog.getByText('已提交审批。', { exact: true })).toBeVisible()
    await expect(submit).toHaveCount(0)
  })

  test('任务中心可取消本人的待审批导出，取消后不能下载', async ({ page }) => {
    await mockPermissions(page, ['user:read', 'export:read', 'export:create'])
    let cancelled = false
    const id = '0195b4e2-0000-7000-8000-000000000313'
    const task = () => ({
      id,
      ownerId: ADMIN_PROFILE.user.id,
      jobType: 'users',
      stage: cancelled ? 'cancelled' : 'approval',
      status: cancelled ? 'failed' : 'pending',
      createdAt: ADMIN_PROFILE.user.createdAt,
      format: 'xlsx',
      rowCount: 5012,
      resourceId: null,
      filters: {},
      columns: ['username', 'name'],
    })
    await page.route('**/api/rpc/admin/exports/list', (route) =>
      route.fulfill({
        json: {
          json: { items: [task()], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 } },
        },
      }),
    )
    await page.route('**/api/rpc/admin/exports/getById', (route) =>
      route.fulfill({ json: { json: task() } }),
    )
    await page.route('**/api/rpc/admin/exports/cancel', (route) => {
      expect(route.request().postDataJSON().json).toEqual({ id })
      cancelled = true
      return route.fulfill({ json: { json: task() } })
    })
    await page.goto('/system/exports')
    await expect(page.getByRole('row', { name: /待审批/ })).toBeVisible()
    await page.getByRole('button', { name: '导出任务详情' }).click()
    const dialog = page.getByRole('dialog', { name: '导出任务详情' })
    await expect(dialog.getByText(id)).toBeVisible()
    await expect(dialog.getByText(/导出内容已固定/)).toBeVisible()
    await expect(dialog.getByRole('button', { name: '提交审批' })).toHaveCount(0)
    await dialog.getByRole('button', { name: '取消任务' }).click()
    expect(cancelled).toBe(false)
    await page.getByRole('alertdialog').getByRole('button', { name: '取消任务' }).click()
    const row = page.getByRole('row', { name: /已取消/ })
    await expect(row).toBeVisible()
    await expect(row.getByRole('button', { name: '下载' })).toBeDisabled()
    expect(cancelled).toBe(true)
  })

  test('登录日志仍可从任务中心集中发起导出', async ({ page }) => {
    await mockPermissions(page, ['export:read', 'export:create', 'audit:read'])
    await page.route('**/api/rpc/admin/exports/create', (route) =>
      route.fulfill({ json: { json: {} } }),
    )
    await page.goto('/system/exports')
    await page.getByRole('button', { name: '发起导出' }).click()
    const dialog = page.getByRole('dialog', { name: '发起异步导出' })
    const jobType = dialog.getByRole('combobox', { name: '导出类型' })
    await jobType.click()
    await expect(page.getByRole('option', { name: /字典|参数/ })).toHaveCount(0)
    await page.getByRole('option', { name: '登录日志' }).click()
    await expect(jobType).toHaveText('登录日志')
    const request = page.waitForRequest('**/api/rpc/admin/exports/create')
    await dialog.getByRole('button', { name: '确认发起' }).click()
    expect((await request).postDataJSON().json).toEqual({ jobType: 'login_logs', format: 'xlsx' })
    await expect(dialog).toBeHidden()
  })
})

test('跨页选择仅包含可操作用户，切换筛选清空选择，确认文案显示数量', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟账号和分页数据')
  await mockPermissions(page, ['user:read', 'user:write'])
  const items = Array.from({ length: 24 }, (_, index) => ({
    ...ADMIN_PROFILE.user,
    id:
      index === 0
        ? ADMIN_PROFILE.user.id
        : `0195b4e2-0000-7000-8000-${String(index).padStart(12, '0')}`,
    name: `用户${index}`,
    isSuperAdmin: index === 23,
    roleIds: [],
    departmentIds: [],
    memberships: [],
    roleBindings: [],
    roleCodes: [],
    updatedAt: ADMIN_PROFILE.user.createdAt,
  }))
  await page.route('**/api/rpc/admin/users/list', (route) => {
    const { page: current, pageSize } = route.request().postDataJSON().json
    return route.fulfill({
      json: {
        json: {
          items: items.slice((current - 1) * pageSize, current * pageSize),
          pagination: {
            page: current,
            pageSize,
            total: items.length,
            totalPages: Math.ceil(items.length / pageSize),
          },
        },
      },
    })
  })
  await page.goto('/system/users')
  const all = page.getByRole('checkbox', { name: '全选当前页可操作用户' })
  await all.click()
  await expect(page.getByText('已选 19 个用户')).toBeVisible()
  await page.getByRole('button', { name: '选择全部匹配用户' }).click()
  await expect(page.getByText('已选 22 个用户')).toBeVisible()
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.getByText('含其他页 19 人')).toBeVisible()
  await expect(all).toBeChecked()
  await all.click()
  await expect(page.getByText('已选 19 个用户')).toBeVisible()
  await page.getByRole('button', { name: '批量删除' }).click()
  await expect(page.getByRole('button', { name: '删除 19 个用户' })).toBeVisible()
  await page.keyboard.press('Escape')
  const search = page.getByPlaceholder('搜索姓名、邮箱或用户名...')
  await search.fill('test')
  await search.press('Enter')
  await expect(page.locator('[data-slot="list-selection-actions"]')).toBeHidden()
})

test('分配角色仅发送勾选变化，改回原值后不允许空提交', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟授权接口核对增删集合')
  await mockPermissions(page, ['user:read', 'user:write', 'role:read'])
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  const user = {
    ...ADMIN_PROFILE.user,
    id: crypto.randomUUID(),
    name: '测试成员',
    isSuperAdmin: false,
    departmentIds: [ADMIN_PROFILE.department.id],
    departmentId: ADMIN_PROFILE.department.id,
    memberships: [ADMIN_PROFILE.department],
    roleBindings: ids.slice(0, 2).map((roleId, i) => ({
      roleId,
      roleCode: ['a', 'b'][i],
      departmentId: null,
      source: 'manual',
      sourceId: 'manual',
      createdAt: ADMIN_PROFILE.user.createdAt,
    })),
    roleIds: ids.slice(0, 2),
    roleCodes: ['a', 'b'],
  }
  const roles = ids.map((id, i) => ({
    id,
    name: ['保留', '移除', '新增'][i],
    code: ['a', 'b', 'c'][i],
    dataScope: 'SELF_ONLY',
    scopeOverrides: [],
    customDepartmentIds: [],
    permissions: [],
    status: 'active',
    isSystem: false,
  }))
  await page.route('**/api/rpc/admin/{users,roles}/list', (route) => {
    const items = route.request().url().endsWith('users/list') ? [user] : roles
    return route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } },
      },
    })
  })
  const changes: unknown[] = []
  await page.route('**/api/rpc/admin/users/assignRoles', (route) => {
    changes.push(route.request().postDataJSON().json)
    return route.fulfill({ json: { json: user } })
  })
  await page.goto('/system/users')
  await page
    .getByRole('row', { name: /测试成员/ })
    .getByRole('button', { name: '更多操作' })
    .click()
  await page.getByRole('menuitem', { name: '分配角色' }).click()
  const dialog = page.getByRole('dialog', { name: /分配角色/ })
  const save = dialog.getByRole('button', { name: '保存授权' })
  const added = dialog.getByRole('checkbox', { name: '选择角色 新增' })
  await added.click()
  await added.click()
  await expect(save).toBeDisabled()
  await added.click()
  await dialog.getByRole('checkbox', { name: '选择角色 移除' }).click()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(changes).toEqual([{ id: user.id, addRoleIds: [ids[2]], removeRoleIds: [ids[1]] }])
})

test('用户权限诊断按目标和操作刷新，展示多份授权和拒绝原因', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定权限来源核对诊断内容和请求')
  await mockPermissions(page, ['user:read', 'user:write', 'role:read'])
  const id = crypto.randomUUID()
  const targetUserId = crypto.randomUUID()
  const items = [
    { id, username: 'operator', name: '维护员' },
    { id: targetUserId, username: 'target', name: '目标成员' },
  ].map((user) => ({
    ...ADMIN_PROFILE.user,
    ...user,
    isSuperAdmin: false,
    roleIds: [],
    departmentIds: [],
    memberships: [],
    roleBindings: [],
    roleCodes: [],
  }))
  await page.route('**/api/rpc/admin/users/list', (route) =>
    route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 } },
      },
    }),
  )
  const calls: unknown[] = []
  await page.route('**/api/rpc/admin/users/diagnoseAccess', (route) => {
    const input = route.request().postDataJSON().json
    calls.push(input)
    const read = input.operation === 'read'
    const source = {
      departmentId: null,
      source: 'manual',
      sourceId: 'manual',
      roleCode: 'auditor',
      permission: 'user:read',
      dataScope: 'ALL',
      overridden: true,
      matched: true,
    }
    return route.fulfill({
      json: {
        json: {
          allowed: read,
          reason: read ? 'allowed' : 'out_of_scope',
          isSuperAdmin: false,
          sources: read
            ? [source, { ...source, roleCode: 'viewer', overridden: false }]
            : [
                {
                  ...source,
                  roleCode: 'editor',
                  permission: 'user:write',
                  dataScope: 'SELF_ONLY',
                  overridden: false,
                  matched: false,
                },
              ],
        },
      },
    })
  })
  await page.goto('/system/users')
  await page
    .getByRole('row', { name: /维护员/ })
    .getByRole('button', { name: '更多操作' })
    .click()
  await page.getByRole('menuitem', { name: '权限诊断' }).click()
  const drawer = page.getByRole('dialog', { name: '权限诊断' })
  await expect(drawer.getByText(/检查 维护员/)).toBeVisible()
  expect(calls).toEqual([])
  await drawer.getByRole('combobox', { name: '目标用户记录' }).fill('target')
  await page.getByRole('option', { name: /目标成员/ }).click()
  await expect(drawer.getByText('允许', { exact: true })).toBeVisible()
  await expect(drawer.getByText('范围命中')).toHaveCount(2)
  await expect(drawer.getByText(/多个角色的授权范围/)).toBeVisible()
  await expect(drawer.getByText('单独设置 · 全部数据')).toBeVisible()
  await expect(drawer.getByText('继承默认 · 全部数据')).toBeVisible()
  await drawer.getByRole('combobox', { name: '要检查的操作' }).click()
  await page.getByRole('option', { name: '编辑基本资料' }).click()
  await expect(drawer.getByText('拒绝', { exact: true })).toBeVisible()
  await expect(drawer.getByText(/不在该操作允许的数据范围内/)).toBeVisible()
  await expect(drawer.getByText('editor · user:write')).toBeVisible()
  await expect(drawer.getByText('未命中')).toBeVisible()
  await expect(drawer.getByText(/auditor/)).toHaveCount(0)
  expect(calls).toEqual([
    { id, targetUserId, operation: 'read' },
    { id, targetUserId, operation: 'update' },
  ])
})

test('缺少角色读取权限时，用户行不提供诊断入口', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定权限验证菜单')
  await mockPermissions(page, ['user:read', 'user:write'])
  await page.goto('/system/users')
  await page
    .getByRole('row', { name: /系统超管/ })
    .getByRole('button', { name: '更多操作' })
    .click()
  await expect(page.getByRole('menuitem', { name: '分配角色' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: '权限诊断' })).toHaveCount(0)
})

test('仅编辑基本资料时不提交调岗或状态变更，也不查询无权读取的部门', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '核对实际发出的查询与用户编辑请求')
  await mockPermissions(page, ['user:read', 'user:write'])
  const updates: unknown[] = []
  let departmentQueries = 0
  await page.route('**/api/rpc/admin/departments/list', (route) => {
    departmentQueries++
    return route.fallback()
  })
  await page.route('**/api/rpc/admin/users/update', (route) => {
    updates.push(route.request().postDataJSON().json)
    return route.fulfill({ json: { json: { id: ADMIN_PROFILE.user.id } } })
  })
  await page.goto('/system/users')
  await page
    .getByRole('row', { name: /系统超管/ })
    .getByRole('button', { name: '编辑' })
    .click()
  const editor = page.getByRole('dialog', { name: '编辑用户' })
  await expect(editor.getByRole('combobox', { name: '所属部门' })).toHaveCount(0)
  await editor.getByRole('textbox', { name: '姓名' }).fill('资料更新')
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect(editor).toBeHidden()
  expect(departmentQueries).toBe(0)
  expect(updates).toHaveLength(1)
  expect(updates[0]).toMatchObject({ name: '资料更新' })
  expect(updates[0]).not.toHaveProperty('departmentId')
  expect(updates[0]).not.toHaveProperty('status')
})

test('多部门用户只提交兼职差量，按选定部门管理手动授权并保留外部依据', async ({ page }) => {
  test.skip(!withDepartments || Boolean(process.env.E2E_BASE_URL), '使用多部门模拟数据')
  await mockPermissions(page, ['user:read', 'user:write', 'role:read', 'department:read'])
  const department = { id: crypto.randomUUID(), code: 'PRODUCT', name: '产品部' }
  const other = { id: crypto.randomUUID(), code: 'DESIGN', name: '设计部' }
  const departments = [ADMIN_PROFILE.department, department, other]
  const role = {
    id: crypto.randomUUID(),
    code: 'product_reader',
    name: '产品只读',
    permissions: ['user:read'],
    dataScope: 'DEPT_ONLY',
    scopeOverrides: [],
    customDepartmentIds: [],
    status: 'active',
    isSystem: false,
  }
  const user = {
    ...ADMIN_PROFILE.user,
    id: crypto.randomUUID(),
    username: 'multi_user',
    name: '跨部门成员',
    isSuperAdmin: false,
    departmentId: ADMIN_PROFILE.department.id,
    departmentName: ADMIN_PROFILE.department.name,
    departmentCode: ADMIN_PROFILE.department.code,
    departmentIds: [ADMIN_PROFILE.department.id, department.id],
    memberships: [ADMIN_PROFILE.department, department],
    roleIds: [role.id],
    roleCodes: [role.code],
    roleBindings: [
      {
        roleId: role.id,
        roleCode: role.code,
        departmentId: department.id,
        source: 'dingtalk',
        sourceId: 'rule-1',
        createdAt: ADMIN_PROFILE.user.createdAt,
      },
    ],
  }
  await page.route('**/api/rpc/admin/{users,departments,roles}/list', (route) => {
    const url = route.request().url()
    const items = url.endsWith('users/list')
      ? [user]
      : url.endsWith('roles/list')
        ? [role]
        : departments
    return route.fulfill({
      json: {
        json: { items, pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 } },
      },
    })
  })
  const changes: unknown[] = []
  await page.route('**/api/rpc/admin/users/{assignRoles,update}', (route) => {
    changes.push(route.request().postDataJSON().json)
    return route.fulfill({ json: { json: user } })
  })
  await page.goto('/system/users')
  const row = page.getByRole('row', { name: /跨部门成员/ })
  await expect(row).toContainText('兼职 · 产品部')
  await row.getByRole('button', { name: /查看授权依据/ }).click()
  await expect(page.getByText('dingtalk · rule-1')).toBeVisible()
  await page.keyboard.press('Escape')
  await row.getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.getByRole('dialog', { name: '编辑用户' })
  await edit.getByRole('button', { name: '解除在产品部的任职' }).click()
  await edit.getByRole('combobox', { name: '兼职部门' }).click()
  await page.getByRole('option', { name: /设计部/ }).click()
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(edit).toBeHidden()
  await row.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: '分配角色' }).click()
  const roles = page.getByRole('dialog', { name: /分配角色/ })
  const select = roles.getByRole('checkbox', { name: '选择角色 产品只读' })
  await expect(select).toBeDisabled()
  await roles.getByRole('combobox', { name: '授权适用范围' }).click()
  await page.getByRole('option', { name: /产品部/ }).click()
  await expect(select).not.toBeChecked()
  await select.click()
  await roles.getByRole('button', { name: '保存授权' }).click()
  await expect(roles).toBeHidden()
  expect(changes).toEqual([
    { id: user.id, addDepartmentIds: [other.id], removeDepartmentIds: [department.id] },
    { id: user.id, departmentId: department.id, addRoleIds: [role.id], removeRoleIds: [] },
  ])
})

test('系统参数手工编辑携带原版本，冲突时保留修改内容', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用编辑冲突模拟')
  await installMockApi(page)
  let submitted: unknown
  await page.route('**/api/rpc/admin/params/update', (route) => {
    submitted = route.request().postDataJSON().json
    return route.fulfill({
      status: 409,
      json: { json: { code: 'CONFLICT', status: 409, message: '请重新加载后再修改' } },
    })
  })
  await page.goto('/system/params')
  await page
    .getByRole('row', { name: /sys\.site_name/ })
    .getByRole('button', { name: '编辑' })
    .click()
  const dialog = page.getByRole('dialog', { name: '编辑系统参数' })
  const description = dialog.getByRole('textbox', { name: /说明/ })
  await description.fill('仅修改说明')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect
    .poll(() => submitted)
    .toMatchObject({
      expectedUpdatedAt: '2026-11-25T00:00:00Z',
      description: '仅修改说明',
    })
  await expect(description).toHaveValue('仅修改说明')
})
