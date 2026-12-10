import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('公告操作超过三项时折叠，菜单保留原来的删除确认', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下构造公告')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: { json: { ...ADMIN_PROFILE, permissions: ['notice:read', 'notice:write'] } },
    }),
  )
  const createdAt = '2026-11-25T00:00:00Z'
  const notice = {
    content: '测试公告正文',
    noticeType: 'announcement',
    targetScope: 'all',
    targetDepartmentIds: [],
    targetRoleIds: [],
    isPinned: false,
    publishedAt: null,
    revokedAt: null,
    publisherId: null,
    publisherName: null,
    readCount: 0,
    createdAt,
    updatedAt: createdAt,
  }
  await page.route('**/api/rpc/admin/notices/list', (route) => {
    const input = route.request().postDataJSON() as { json?: { status?: string } } | null
    const items = [
      {
        ...notice,
        id: '0195b4e2-0000-7000-8000-000000000401',
        title: '草稿公告',
        status: 'draft',
      },
      {
        ...notice,
        id: '0195b4e2-0000-7000-8000-000000000402',
        title: '已发布公告',
        status: 'published',
        publishedAt: createdAt,
      },
    ].filter((item) => !input?.json?.status || input.json.status === item.status)
    return route.fulfill({
      json: {
        json: {
          items,
          pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 },
        },
      },
    })
  })

  await page.goto('/system/notices')
  const published = page.getByRole('row', { name: /已发布公告/ })
  await expect(published.getByRole('button', { name: '查看' })).toBeVisible()
  await expect(published.getByRole('button', { name: '撤回' })).toBeVisible()
  await expect(published.getByRole('button', { name: '更多操作' })).toHaveCount(0)

  const draftActions = page
    .getByRole('row', { name: /草稿公告/ })
    .locator('[data-slot="row-actions"]')
  const moreActions = draftActions.getByRole('button', { name: '更多操作' })
  await expect(moreActions).toBeVisible()
  await expect(draftActions.getByRole('button')).toHaveCount(3)
  await expect(draftActions.getByRole('button', { name: '查看' })).toBeVisible()
  await expect(draftActions.getByRole('button', { name: '编辑' })).toBeVisible()
  const actionHeader = page.getByRole('columnheader', { name: '操作' })
  const widthWithDraft = await actionHeader.evaluate(
    (header) => header.getBoundingClientRect().width,
  )
  const inlineWidth = await draftActions.evaluate(
    (actions) => actions.getBoundingClientRect().width,
  )
  await moreActions.press('Enter')
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('menuitem')).toHaveText(['发布', '删除'])
  await menu.getByRole('menuitem', { name: '删除' }).click()
  await expect(page.getByRole('alertdialog', { name: '确认删除公告' })).toBeVisible()
  await page.getByRole('button', { name: '取消' }).click()

  await page.getByRole('combobox', { name: '按公告状态筛选' }).click()
  await page.getByRole('option', { name: '已发布', exact: true }).click()
  await expect(draftActions).toHaveCount(0)
  const widthWithoutDraft = await actionHeader.evaluate(
    (header) => header.getBoundingClientRect().width,
  )
  const publishedWidth = await published
    .locator('[data-slot="row-actions"]')
    .evaluate((actions) => actions.getBoundingClientRect().width)
  expect(widthWithDraft - widthWithoutDraft).toBeCloseTo(inlineWidth - publishedWidth, 0)
  expect(widthWithoutDraft).toBeLessThan(widthWithDraft)
})

test('用户操作菜单保留禁止删除超级管理员的限制', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地接口模拟下覆盖写权限')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
      },
    }),
  )

  await page.goto('/system/users')
  const actions = page.getByRole('row', { name: /系统超管/ }).locator('[data-slot="row-actions"]')
  await actions.getByRole('button', { name: '更多操作' }).click()
  const deleteAction = page.getByRole('menuitem', { name: '删除' })
  await expect(deleteAction).toBeDisabled()
  await expect(deleteAction).toHaveAccessibleDescription('超级管理员账号不可删除')
})

test('操作区按钮默认显示图标，可即时改为文字并在刷新后保留', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的用户与系统参数列表数据')
  await installMockApi(page)
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
      },
    }),
  )
  await page.goto('/system/users')

  const userActions = page.getByRole('row', { name: /系统超管/, includeHidden: true })
  const editUser = userActions.getByRole('button', { name: '编辑', includeHidden: true })
  const more = userActions.getByRole('button', { name: '更多操作', includeHidden: true })
  const preferences = page.getByRole('dialog', { name: '设置', exact: true })
  const buttonType = preferences.getByRole('group', { name: '操作区按钮类型' })
  const icon = buttonType.getByRole('button', { name: '图标' })
  const text = buttonType.getByRole('button', { name: '文字' })

  await expect(editUser.locator('svg')).toBeVisible()
  await expect(more.locator('svg')).toBeVisible()
  await page.locator('[data-sidebar="footer"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  await preferences.getByRole('button', { name: '数据表格', exact: true }).click()
  await expect(icon).toHaveAttribute('aria-pressed', 'true')

  await text.press('Enter')
  await expect(text).toHaveAttribute('aria-pressed', 'true')
  await expect(editUser).toHaveText('编辑')
  await expect(editUser.locator('svg')).toHaveCount(0)
  await expect(more).toHaveText('更多操作')
  await preferences.getByRole('button', { name: '关闭', exact: true }).click()

  await page.setViewportSize({ width: 320, height: 720 })
  await page.reload()
  await expect(editUser).toHaveText('编辑')
  await more.click()
  await expect(page.getByRole('menuitem', { name: '删除' })).toBeDisabled()

  await page.goto('/system/params')
  const editParam = page
    .getByRole('row', { name: /平台名称/ })
    .getByRole('button', { name: '编辑' })
  await expect(editParam).toHaveText('编辑')
  await editParam.click()
  await expect(page.getByRole('dialog', { name: '编辑系统参数' })).toBeVisible()
})
