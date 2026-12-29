import { expect, test } from '@playwright/test'

import { isPermission } from '@verluma/contract/permissions'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test.beforeEach(async ({ page }) => {
  await installMockApi(page, 'admin')
})

test('保存显示名称直接采用服务端回执，重新打开显示最新值', async ({ page }) => {
  let profileReads = 0
  let interactions = 0
  let user = ADMIN_PROFILE.user
  await page.route('**/api/rpc/admin/auth/me', (route) => {
    if (route.request().headers()['x-verluma-activity'] === '1') {
      interactions++
    } else {
      profileReads++
    }
    return route.fulfill({ json: { json: { ...ADMIN_PROFILE, user } } })
  })
  await page.route('**/api/rpc/admin/auth/updateProfile', (route) => {
    expect(route.request().postDataJSON().json.name.trim()).toBe('测试账号')
    user = { ...user, name: '测试账号' }
    return route.fulfill({ json: { json: user } })
  })
  await page.goto('/settings?section=profile')
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const edit = settings.getByRole('button', { name: '编辑', exact: true })
  const profile = page.getByRole('dialog', { name: '编辑个人资料' })
  await edit.click()
  await profile.getByLabel('显示名称').fill(' 测试账号 ')
  await profile.getByRole('button', { name: '保存' }).click()
  await expect(profile).toBeHidden()
  await expect(settings.getByText('测试账号', { exact: true }).first()).toBeVisible()
  expect(profileReads).toBe(1)
  expect(interactions).toBe(1)
  await edit.click()
  await expect(profile.getByLabel('显示名称')).toHaveValue('测试账号')
  await profile.getByLabel('显示名称').fill('未保存')
  await profile.getByRole('button', { name: '取消' }).click()
  await edit.click()
  await expect(profile.getByLabel('显示名称')).toHaveValue('测试账号')
})

test('取消修改密码并重新打开后，不再回填旧输入', async ({ page }) => {
  await page.goto('/settings?section=security')
  const edit = page.getByRole('button', { name: '修改密码', exact: true })
  const dialog = page.getByRole('dialog', { name: '修改登录密码' })
  await edit.click()
  const current = dialog.getByLabel('当前密码', { exact: true })
  await current.fill('test-password')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await edit.click()
  await expect(current).toHaveValue('')
})

test('关闭两步验证只刷新一次资料，迟到的改名回执不覆盖验证状态', async ({ page }) => {
  let enabled = true
  let profileReads = 0
  let interactions = 0
  let name = ADMIN_PROFILE.user.name
  const saving = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/auth/me', (route) => {
    if (route.request().headers()['x-verluma-activity'] === '1') {
      interactions++
    } else {
      profileReads++
    }
    const user = { ...ADMIN_PROFILE.user, name, twoFactorEnabled: enabled }
    return route.fulfill({ json: { json: { ...ADMIN_PROFILE, user, twoFactorAvailable: true } } })
  })
  await page.route('**/api/rpc/admin/auth/updateProfile', async (route) => {
    name = '测试账号'
    const user = { ...ADMIN_PROFILE.user, name, twoFactorEnabled: enabled }
    saving.resolve()
    await release.promise
    return route.fulfill({ json: { json: user } })
  })
  await page.route('**/api/auth/two-factor/disable', (route) => {
    enabled = false
    return route.fulfill({ json: { status: true } })
  })
  await page.goto('/settings?section=profile')
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '编辑', exact: true }).click()
  const profile = page.getByRole('dialog', { name: '编辑个人资料' })
  await profile.getByLabel('显示名称').fill('测试账号')
  await profile.getByRole('button', { name: '保存' }).click()
  await saving.promise
  await page.keyboard.press('Escape')
  await expect(profile).toBeHidden()
  await settings.getByRole('button', { name: '账号安全' }).click()
  const disable = page.getByRole('button', { name: '关闭两步验证' })
  await disable.click()
  const dialog = page.getByRole('dialog', { name: '关闭两步验证' })
  await dialog.getByLabel('当前密码', { exact: true }).fill('未提交的密码')
  await dialog.getByRole('button', { name: '取消' }).click()
  await disable.click()
  await expect(dialog.getByLabel('当前密码', { exact: true })).toHaveValue('')
  await dialog.getByLabel('当前密码', { exact: true }).fill('test-password')
  await dialog.getByRole('button', { name: '确认关闭' }).click()
  const enable = page.getByRole('button', { name: '开启两步验证' })
  await expect(enable).toBeVisible()
  expect(profileReads).toBe(2)
  expect(interactions).toBe(1)
  release.resolve()
  await expect(page.getByText('个人资料已更新')).toBeVisible()
  await expect(enable).toBeVisible()
})

test('快捷键拒绝冲突、实时更新提示并在刷新后生效', async ({ page }) => {
  await page.goto('/settings?section=shortcuts')

  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const shortcut = dialog.getByRole('button', { name: '修改打开或关闭快捷指令的快捷键' })
  await shortcut.click()
  await page.keyboard.press('Control+F')
  await expect(dialog.getByRole('alert')).toContainText('打开快捷指令（备用）')
  await page.keyboard.press('Control+Alt+Y')
  await expect(shortcut).toHaveAttribute('aria-pressed', 'false')
  await dialog.getByRole('button', { name: '停用打开快捷指令（备用）的快捷键' }).click()
  await expect(dialog.getByRole('button', { name: '修改打开快捷指令（备用）的快捷键' })).toHaveText(
    '未开启',
  )
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  const commandTrigger = page.getByRole('button', { name: '快捷指令和快捷搜索' })
  await expect(commandTrigger).toHaveAttribute('aria-keyshortcuts', 'Control+Alt+Y')
  await page.reload()
  await expect(commandTrigger).toHaveAttribute('aria-keyshortcuts', 'Control+Alt+Y')
  await page.keyboard.press('Control+Alt+Y')
  await expect(page.getByRole('dialog', { name: '快捷搜索' })).toBeVisible()
})

test('普通公告和成功的任务可静默，安全公告与任务失败仍弹出', async ({ page }) => {
  await page.addInitScript(() => {
    class TestEventSource extends EventTarget {
      private forward = (event: Event) => {
        const { detail } = event as CustomEvent<{ type: string; payload: unknown }>
        this.dispatchEvent(new MessageEvent(detail.type, { data: JSON.stringify(detail.payload) }))
      }

      constructor() {
        super()
        window.addEventListener('test-sse-event', this.forward)
      }

      close() {
        window.removeEventListener('test-sse-event', this.forward)
      }
    }

    Object.defineProperty(window, 'EventSource', { value: TestEventSource })
  })
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  async function openNotificationSettings() {
    await expect(page.locator('[data-slot="admin-shell"]')).toBeVisible()
    await page.keyboard.press('Control+,')
    await dialog
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '通知偏好' })
      .click()
  }

  await page.goto('/system/users')
  await openNotificationSettings()
  const inboxOnly = dialog
    .getByRole('group', { name: '普通公告' })
    .getByRole('button', { name: '仅通知中心' })
  await inboxOnly.click()
  await expect(inboxOnly).toHaveAttribute('aria-pressed', 'true')
  if (isPermission('import:read')) {
    await dialog
      .getByRole('group', { name: '导入成功' })
      .getByRole('button', { name: '仅通知中心' })
      .click()
    await dialog
      .getByRole('group', { name: '导出成功' })
      .getByRole('button', { name: '仅通知中心' })
      .click()
  }
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  await page.evaluate(() => {
    const send = (type: string, payload: unknown) =>
      window.dispatchEvent(new CustomEvent('test-sse-event', { detail: { type, payload } }))
    send('notice.published', { title: '普通公告测试', noticeType: 'announcement' })
    send('notice.published', { title: '安全公告测试', noticeType: 'security' })
    send('export.completed', { jobId: 'export-1', filename: '测试导出' })
    send('import.completed', { jobId: 'import-1', totalRows: 5, failedRows: 0 })
    send('import.failed', {})
  })
  await expect(page.getByText(/安全公告测试/)).toBeVisible()
  await expect(page.getByText(/普通公告测试/)).toHaveCount(0)
  await expect(page.getByText(/导出任务已完成/)).toHaveCount(0)
  await expect(page.getByText(/批量导入任务已完成/)).toHaveCount(0)
  if (isPermission('import:read')) {
    await expect(page.getByText(/批量导入任务执行失败/)).toBeVisible()
  }
  await page.reload()
  await openNotificationSettings()
  await expect(inboxOnly).toHaveAttribute('aria-pressed', 'true')
})

test('用户视图保存状态和显示，可设为默认并恢复普通视图', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto('/system/users')

  await page.getByRole('combobox', { name: '全部状态' }).click()
  await page.getByRole('option', { name: '正常使用', exact: true }).click()
  const displayTrigger = page.getByRole('button', { name: '显示设置' })
  await expect(page.getByRole('tab', { name: '已保存视图' })).toHaveCount(0)
  await displayTrigger.click()
  const display = page.getByRole('dialog', { name: '显示设置' })
  const displayTab = display.getByRole('tab', { name: '显示', exact: true })
  const savedTab = display.getByRole('tab', { name: '已保存视图' })
  const views = display.getByRole('tabpanel', { name: '已保存视图' })
  const viewName = views.getByRole('textbox', { name: '视图名称' })
  const save = views.getByRole('button', { name: '保存', exact: true })
  const saved = views.getByRole('button', { name: '运行中的账号', exact: true })
  const actions = views.getByRole('button', { name: '视图操作：运行中的账号' })
  const standard = views.getByRole('button', { name: '普通视图' })

  await display.getByText('紧凑', { exact: true }).click()
  await display.getByRole('checkbox', { name: '创建时间' }).uncheck()
  await expect(viewName).toBeHidden()
  await displayTab.press('ArrowRight')
  await expect(savedTab).toBeFocused()
  await savedTab.press('Enter')
  await expect(views.getByText('暂无已保存的视图')).toBeVisible()
  await expect(save).toBeDisabled()
  await viewName.fill('运行中的账号')
  await save.click()
  await expect(saved).toHaveAttribute('aria-pressed', 'true')
  await viewName.fill(' 运行中的账号 ')
  await expect(views.getByRole('status')).toHaveText('已存在同名视图。')
  await expect(save).toBeDisabled()
  await viewName.clear()
  await actions.press('Enter')
  await page.getByRole('menuitem', { name: '设为默认' }).click()
  await expect(saved).toHaveAccessibleDescription('默认视图：运行中的账号')
  await standard.click()
  await expect(standard).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveText('全部状态')
  await displayTab.click()
  await display.getByRole('button', { name: '恢复默认', exact: true }).click()
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('combobox', { name: '全部状态' })).toHaveText('全部状态')
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toBeVisible()
  const filteredRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/users/list') && request.postDataJSON()?.json?.status === 'active',
  )
  await page.goto('/system/users')
  await filteredRequest
  await expect(page.getByRole('columnheader', { name: '创建时间' })).toHaveCount(0)
  await displayTrigger.click()
  await expect(display.getByRole('radio', { name: '紧凑' })).toBeChecked()
  await savedTab.click()
  await expect(saved).toHaveAttribute('aria-pressed', 'true')
  await actions.click()
  await expect(page.getByRole('menuitem', { name: '取消默认' })).toBeVisible()
  await page.getByRole('menuitem', { name: '删除视图' }).click()
  await expect(saved).toHaveCount(0)
  await expect(views.getByText('暂无已保存的视图')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await displayTrigger.click()
  await savedTab.click()
  await expect(saved).toHaveAccessibleDescription('默认视图：运行中的账号')
})

test('重新生成恢复码验证当前密码，关闭弹窗后清除明文', async ({ page }) => {
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          twoFactorAvailable: true,
          user: { ...ADMIN_PROFILE.user, twoFactorEnabled: true },
        },
      },
    }),
  )
  await page.route('**/api/auth/two-factor/generate-backup-codes', (route) => {
    const { password } = route.request().postDataJSON() as { password: string }
    expect(password).toBe('confirmed-password')
    return route.fulfill({ json: { status: true, backupCodes: ['test-new-backup-code'] } })
  })
  await page.goto('/settings?section=security')

  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const regenerate = settings.getByRole('button', { name: '重新生成恢复码' })
  const dialog = page.getByRole('dialog', { name: '重新生成恢复码' })
  await regenerate.click()
  await dialog.getByLabel('当前密码', { exact: true }).fill('confirmed-password')
  await dialog.getByRole('button', { name: '重新生成恢复码' }).click()
  await expect(dialog.getByText('test-new-backup-code')).toBeVisible()
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click()
  await expect(dialog).toHaveCount(0)
  await regenerate.click()
  await expect(dialog.getByLabel('当前密码', { exact: true })).toHaveValue('')
  await expect(dialog.getByText('test-new-backup-code')).toHaveCount(0)
})
