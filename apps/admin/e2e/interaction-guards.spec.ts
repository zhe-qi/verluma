import { expect, test, type Page } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test.beforeEach(async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟接口控制提交时机')
  await installMockApi(page)
})

async function users(page: Page, force = false) {
  await page.route('**/api/rpc/admin/auth/me', (r) =>
    r.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          user: { ...ADMIN_PROFILE.user, mustChangePassword: force },
          permissions: [...ADMIN_PROFILE.permissions, 'user:write'],
        },
      },
    }),
  )
  await page.goto('/system/users')
}

test('重置密码等待期间锁定输入与退出，成功后关闭', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/users/resetPassword', async (route) => {
    await gate.promise
    await route.fulfill({ json: { json: { success: true } } })
  })
  await users(page)
  await page.locator('tbody').getByLabel('更多操作').click()
  await page.getByRole('menuitem', { name: '重置密码' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('随机生成').click()
  await dialog.getByText('确认重置').click()
  try {
    await expect(dialog.getByText('取消')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('form')).toHaveAttribute('inert', '')
  } finally {
    gate.resolve()
  }
  await expect(dialog).toBeHidden()
})

test('强制改密横屏校验后仍可滚到两个操作', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 320 })
  await users(page, true)
  const dialog = page.getByRole('dialog')
  const submit = dialog.getByText('确认修改', { exact: true })
  await submit.click()
  await expect(dialog.getByText('请输入当前密码', { exact: true })).toBeVisible()
  await submit.scrollIntoViewIfNeeded()
  await expect(submit).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByText('退出登录')).toBeInViewport({ ratio: 1 })
})

test('窄表保留账号和操作入口，放宽后恢复文字操作', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('layout_table_action_button_type', 'text'))
  await page.setViewportSize({ width: 320, height: 680 })
  await users(page)
  const row = page.locator('tbody tr').first()
  await row.waitFor()
  await expect
    .poll(async () => (await row.locator('td').last().boundingBox())?.width)
    .toBeLessThan(100)
  await row.getByLabel('更多操作').click()
  await expect(page.getByRole('menuitem', { name: '编辑', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1366, height: 768 })
  await expect(row.getByText('编辑', { exact: true })).toBeVisible()
})

test('公告关闭前确认，可继续编辑或放弃修改', async ({ page }) => {
  await page.route('**/api/rpc/admin/auth/me', (r) =>
    r.fulfill({
      json: { json: { ...ADMIN_PROFILE, permissions: ['notice:read', 'notice:write'] } },
    }),
  )
  await page.route('**/api/rpc/admin/notices/list', (r) =>
    r.fulfill({
      json: { json: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } } },
    }),
  )
  await page.goto('/system/notices')
  await page.getByRole('button', { name: '新建公告' }).first().click()
  const editor = page.getByRole('textbox', { name: '公告正文' })
  await editor.fill('未完成的公告')
  await editor.press('End')
  await editor.press('Shift+Home')
  await editor.press('ControlOrMeta+b')
  await expect(editor.locator('strong')).toHaveText('未完成的公告')
  await expect(page.locator('[data-slot=sidebar]').first()).toHaveAttribute(
    'data-state',
    'expanded',
  )
  await editor.press('Escape')
  await page.getByText('继续编辑', { exact: true }).click()
  await expect(editor).toHaveText('未完成的公告')
  await page.getByRole('dialog').getByText('取消', { exact: true }).click()
  await page.getByText('放弃修改', { exact: true }).click()
  await expect(editor).toBeHidden()
})

function member(index: number) {
  return {
    ...ADMIN_PROFILE.user,
    id: '0195b4e2-0000-7000-8000-000000000' + (300 + index),
    name: '成员' + index,
    assignedAt: ADMIN_PROFILE.user.createdAt,
    hasManualGlobalGrant: true,
    roleBindings: [],
  }
}

async function openMembers(page: Page, count: number | (() => number)) {
  await page.route('**/api/rpc/admin/roles/listMembers', (route) => {
    const total = typeof count === 'number' ? count : count()
    const { page: current, keyword } = route.request().postDataJSON().json
    const start = (current - 1) * 20
    const items = keyword
      ? [member(2)]
      : Array.from({ length: Math.min(20, total - start) }, (_, i) => member(start + i))
    return route.fulfill({
      json: {
        json: {
          items,
          pagination: {
            page: current,
            pageSize: 20,
            total: keyword ? 1 : total,
            totalPages: keyword ? 1 : Math.ceil(total / 20),
          },
        },
      },
    })
  })
  await page.goto('/system/roles')
  await page.getByRole('button', { name: '成员管理' }).click()
  return page.getByRole('dialog')
}

test('搜索成员清除旧勾选，只移出当前筛选选中的成员', async ({ page }) => {
  let ids: string[] = []
  await page.route('**/api/rpc/admin/roles/removeMembers', (route) => {
    ids = route.request().postDataJSON().json.userIds
    return route.fulfill({ json: { json: { removedCount: 1 } } })
  })
  const drawer = await openMembers(page, 3)
  await drawer.getByLabel('选择成员 成员0', { exact: true }).click()
  await drawer.getByPlaceholder(/搜索成员姓名/).fill('成员2')
  await expect(drawer.getByText('共 1 条')).toBeVisible()
  await drawer.getByLabel('全选当前页成员').click()
  await drawer.getByRole('button', { name: /批量移出/ }).click()
  await expect.poll(() => ids).toEqual([member(2).id])
})

test('跨页移出最多选择一百人，拒绝超限全选', async ({ page }) => {
  const drawer = await openMembers(page, 101)
  /* oxlint-disable no-await-in-loop -- 必须顺序翻页，验证每次全选均保留前页的选择。 */
  for (let i = 1; i <= 6; i++) {
    await drawer.getByText('第 ' + i + ' / 6 页').waitFor()
    await drawer.getByLabel('全选当前页成员').click()
    if (i < 6) {
      await drawer.getByText('下一页').click()
    }
  }
  /* oxlint-enable no-await-in-loop */
  await expect(drawer.getByText('批量移出（100）')).toBeVisible()
  await expect(page.getByText(/一次最多选择 100 人/)).toBeVisible()
})

test('提交添加成员期间禁止更改选择或关闭', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/users/list', (r) =>
    r.fulfill({
      json: {
        json: {
          items: [member(1), member(2)],
          pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        },
      },
    }),
  )
  await page.route('**/api/rpc/admin/roles/assignMembers', async (r) => {
    await gate.promise
    await r.fulfill({ json: { json: { assignedCount: 1 } } })
  })
  const drawer = await openMembers(page, 0)
  await drawer.getByText('批量添加成员', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: /批量添加成员/ })
  await dialog.getByText('成员1', { exact: true }).click()
  await dialog.locator('[data-slot=dialog-footer] button').last().click()
  try {
    await expect(dialog.getByText('取消')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog.getByRole('checkbox').last()).toBeDisabled()
  } finally {
    gate.resolve()
  }
  await expect(dialog).toBeHidden()
})

test('移出末页最后一人后返回仍有成员的上一页', async ({ page }) => {
  let total = 21
  await page.route('**/api/rpc/admin/roles/removeMembers', (route) => {
    total--
    return route.fulfill({ json: { json: { removedCount: 1 } } })
  })
  const drawer = await openMembers(page, () => total)
  await drawer.getByText('下一页').click()
  await expect(drawer.getByText('第 2 / 2 页')).toBeVisible()
  await drawer.getByRole('button', { name: '移出成员', exact: true }).click()
  await expect(drawer.getByText('共 20 条')).toBeVisible()
  await expect(drawer.getByText('第 1 / 1 页')).toBeVisible()
})

test('工作标签支持键盘切换、关闭和焦点恢复', async ({ page }) => {
  await page.goto('/system/users')
  const sidebar = page.locator('[data-slot=sidebar]').first()
  await sidebar.getByRole('link', { name: '系统参数' }).click()
  const tabs = page.getByRole('tablist', { name: '已打开页面标签' })
  const params = tabs.getByRole('tab', { name: /系统参数/ })
  const usersTab = tabs.getByRole('tab', { name: /用户管理/ })
  await expect(params).toHaveAttribute('tabindex', '0')
  await params.focus()
  await page.keyboard.press('Shift+Tab')
  const close = tabs.getByRole('button', { name: '关闭用户管理标签' })
  await expect(close).toBeFocused()
  await expect(close).toHaveCSS('opacity', '1')
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowLeft')
  await expect(usersTab).toBeFocused()
  await expect(page).toHaveURL(/\/system\/users/)
  await page.keyboard.press('End')
  await expect(params).toBeFocused()
  await page.keyboard.press('Delete')
  await expect(params).toHaveCount(0)
  await expect(usersTab).toBeFocused()
  await page.keyboard.press('ControlOrMeta+b')
  await expect(sidebar).toHaveAttribute('data-state', 'collapsed')
})

for (const fixed of [false, true]) {
  test(`双列侧栏键盘进出子菜单，固定状态 ${fixed}`, async ({ page }) => {
    await page.addInitScript((pinned) => {
      localStorage.setItem('layout_mode', 'sidebar-mixed-nav')
      localStorage.setItem('layout_mixed_sidebar_fixed', String(pinned))
    }, fixed)
    await page.goto('/system/params')
    const rail = page.locator('[data-sidebar=rail-item]').filter({ hasText: '组织与权限' })
    const panel = page.locator('[data-slot=mixed-sidebar-panel]')
    await rail.focus()
    await page.keyboard.press('ArrowRight')
    await expect(panel.getByRole('link', { name: '用户管理' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('link', { name: '角色权限' })).toBeFocused()
    await page.locator('[data-sidebar=rail-item]').filter({ hasText: '系统管理' }).hover()
    await page.keyboard.press('Escape')
    await expect(rail).toBeFocused()
    await expect(panel).toHaveCount(fixed ? 1 : 0)
    await page.keyboard.press('ArrowRight')
    await expect(panel.getByRole('link', { name: '用户管理' })).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(rail).toBeFocused()
  })
}

test('窄屏审计分类与显示设置共用首行', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await page.goto('/system/audit-logs')
  const list = page.getByRole('tablist', { name: '审计日志分类' })
  const settings = page.getByRole('button', { name: '显示设置' })
  async function checkRow() {
    await expect(settings).toBeVisible()
    const center = (el: Element) =>
      el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2
    await expect
      .poll(async () => Math.abs((await list.evaluate(center)) - (await settings.evaluate(center))))
      .toBeLessThan(2)
  }
  await checkRow()
  await list.getByRole('tab', { name: '登录日志' }).click()
  await checkRow()
})

test('窄屏字典名称完整可见，操作折叠并保留预设保护', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await page.goto('/system/dicts')
  const row = page.getByRole('row').filter({ hasText: 'record_status' })
  await row.getByLabel('更多操作').click({ timeout: 5000 })
  await expect(page.getByRole('menuitem', { name: '字典项' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /删除/ })).toBeDisabled()
  await page.keyboard.press('Escape')
  const end = await row
    .locator('td')
    .nth(1)
    .evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect().right
    })
  expect(end).toBeLessThanOrEqual(
    await row
      .locator('td')
      .last()
      .evaluate((el) => el.getBoundingClientRect().left),
  )
})
