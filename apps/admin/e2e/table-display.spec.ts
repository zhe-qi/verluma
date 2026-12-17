import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('列表显示设置即时调整行高和列可见性，并按列表保存和恢复', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的用户与参数列表数据')
  await installMockApi(page, 'admin')
  await page.goto('/system/users')

  const table = page.locator('table[data-density]:not([role="status"] *)')
  const row = table.locator('tbody tr').filter({ hasText: ADMIN_PROFILE.user.name })
  const createdAt = table.getByRole('columnheader', { name: '创建时间' })
  const identity = table.getByRole('columnheader', { name: '用户 / 登录账号' })
  const actions = table.getByRole('columnheader', { name: '操作' })
  const settings = page
    .getByRole('button', { name: '显示设置' })
    .and(page.locator('[aria-haspopup="dialog"]'))
  const panel = page.getByRole('dialog', { name: '显示设置' })
  const column = panel.getByRole('checkbox', { name: '创建时间' })

  await expect(createdAt).toBeVisible()
  await expect(row).toBeVisible()
  const standardHeight = (await row.boundingBox())!.height
  await settings.press('Enter')
  await expect(panel.getByRole('tab', { name: '显示', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  const columns = panel.getByRole('group', { name: '显示列' })
  await expect(columns.getByText('已选 4/4')).toBeVisible()
  const standard = panel.getByRole('radio', { name: '标准' })
  const compact = panel.getByRole('radio', { name: '紧凑' })
  const comfortable = panel.getByRole('radio', { name: '宽松' })
  await expect(standard).toBeChecked()
  await standard.press('ArrowRight')
  await expect(comfortable).toBeChecked()
  await expect.poll(async () => (await row.boundingBox())!.height).toBeGreaterThan(standardHeight)
  await comfortable.press('ArrowLeft')
  await standard.press('ArrowLeft')
  await expect(compact).toBeChecked()
  await expect.poll(async () => (await row.boundingBox())!.height).toBeLessThan(standardHeight)

  await columns.getByText('创建时间', { exact: true }).click()
  await expect(column).not.toBeChecked()
  await expect(columns.getByText('已选 3/4')).toBeVisible()
  await expect(createdAt).toHaveCount(0)
  await expect(identity).toBeVisible()
  await expect(actions).toBeVisible()
  await expect(panel.getByRole('checkbox', { name: '用户 / 登录账号' })).toHaveCount(0)
  await expect(panel.getByRole('checkbox', { name: '操作', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settings).toBeFocused()

  await page.goto('/system/params')
  await expect(table).toHaveAttribute('data-density', 'standard')
  await settings.click()
  await expect(panel.getByRole('tablist')).toHaveCount(0)
  await page.goto('/system/users')
  await page.reload()
  await expect(table).toHaveAttribute('data-density', 'compact')
  await expect(createdAt).toHaveCount(0)

  await page.setViewportSize({ width: 320, height: 480 })
  await settings.click()
  await expect(compact).toBeChecked()
  await expect(column).not.toBeChecked()
  const popupBox = await panel.boundingBox()
  expect(popupBox!.x).toBeGreaterThanOrEqual(0)
  expect(popupBox!.y).toBeGreaterThanOrEqual(0)
  expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(320)
  expect(popupBox!.y + popupBox!.height).toBeLessThanOrEqual(480)
  await panel.getByRole('button', { name: '恢复默认' }).click()
  await expect(standard).toBeChecked()
  await expect(column).toBeChecked()
  await expect(createdAt).toBeVisible()
  await page.reload()
  await expect(table).toHaveAttribute('data-density', 'standard')
  await expect(createdAt).toBeVisible()
})

test('默认表格密度即时生效、刷新保留，并允许单表覆盖', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的用户列表数据')
  await installMockApi(page, 'admin')
  await page.goto('/system/users')

  const table = page.locator('table[data-density]:not([role="status"] *)')
  const displayButton = page
    .getByRole('button', { name: '显示设置' })
    .and(page.locator('[aria-haspopup="dialog"]'))
  const display = page.getByRole('dialog', { name: '显示设置' })
  const preferences = page.getByRole('dialog', { name: '设置', exact: true })
  const categories = preferences.getByRole('navigation', { name: '设置分类' })
  const tableCategory = categories.getByRole('button', { name: '数据表格' })
  const density = preferences.getByRole('group', { name: '默认表格密度' })

  async function openPreferences() {
    await page.locator('[data-sidebar="footer"]').getByRole('button').click()
    await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  }

  await expect(table).toHaveAttribute('data-density', 'standard')
  await displayButton.click()
  await display.getByRole('checkbox', { name: '创建时间' }).uncheck()
  await page.keyboard.press('Escape')

  await openPreferences()
  await tableCategory.click()
  await expect(density.getByRole('button', { name: '标准' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await density.getByRole('button', { name: '宽松' }).click()
  await preferences.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(table).toHaveAttribute('data-density', 'comfortable')
  await expect(table.getByRole('columnheader', { name: '创建时间' })).toHaveCount(0)
  await page.reload()
  await expect(table).toHaveAttribute('data-density', 'comfortable')

  await page.evaluate((userId) => {
    localStorage.setItem(
      `admin.table-display.v1:${userId}:users`,
      JSON.stringify({ density: 'standard', hiddenColumns: ['createdAt'] }),
    )
  }, ADMIN_PROFILE.user.id)
  await page.reload()
  await expect(table).toHaveAttribute('data-density', 'comfortable')
  await expect(table.getByRole('columnheader', { name: '创建时间' })).toHaveCount(0)

  await displayButton.click()
  await display.getByRole('radio', { name: '宽松' }).press('ArrowLeft')
  await expect(table).toHaveAttribute('data-density', 'standard')
  await page.reload()
  await expect(table).toHaveAttribute('data-density', 'standard')
  await displayButton.click()
  await display.getByRole('button', { name: '恢复默认' }).click()
  await expect(table).toHaveAttribute('data-density', 'comfortable')
  await page.keyboard.press('Escape')

  await openPreferences()
  await categories.getByRole('button', { name: '界面外观' }).click()
  await preferences.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '恢复默认', exact: true }).click()
  await tableCategory.click()
  await expect(density.getByRole('button', { name: '标准' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await preferences.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(table).toHaveAttribute('data-density', 'standard')
})

test('操作区默认固定，单表可关闭或覆盖全局设置', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定的系统参数与用户列表数据')
  await page.setViewportSize({ width: 430, height: 900 })
  await installMockApi(page, 'admin')
  await page.goto('/system/params')

  const actionHeader = page
    .locator('table[data-density]:not([role="status"] *)')
    .getByRole('columnheader', { name: '操作', exact: true })
  const displayButton = page.getByRole('button', { name: '显示设置', exact: true })
  const display = page.getByRole('dialog', { name: '显示设置' })
  const pinActions = display.getByRole('switch', { name: '固定操作列', exact: true })
  const preferences = page.getByRole('dialog', { name: '设置', exact: true })
  const globalPinActions = preferences.getByRole('switch', { name: '默认操作区固定' })

  const actionRightGap = () =>
    actionHeader.evaluate((header) => {
      const container = header.closest('[data-slot="table-container"]')!
      return header.getBoundingClientRect().right - container.getBoundingClientRect().right
    })

  await displayButton.click()
  await expect(pinActions).toBeChecked()
  await expect.poll(actionRightGap).toBeLessThan(1)
  await pinActions.uncheck()
  await expect.poll(actionRightGap).toBeGreaterThan(1)
  await page.reload()
  await expect.poll(actionRightGap).toBeGreaterThan(1)
  await displayButton.click()
  await pinActions.check()
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('[data-sidebar="footer"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: '偏好设置与账号信息' }).click()
  await preferences
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '数据表格' })
    .click()
  await expect(globalPinActions).toBeChecked()
  await globalPinActions.click()
  await expect(globalPinActions).not.toBeChecked()
  await preferences.getByRole('button', { name: '关闭', exact: true }).click()

  await page.reload()
  await displayButton.click()
  await expect(pinActions).toBeChecked()
  await display.getByRole('button', { name: '恢复默认' }).click()
  await expect(pinActions).not.toBeChecked()

  await page.goto('/system/users')
  await displayButton.click()
  await expect(pinActions).not.toBeChecked()
})

test('拖动表头调整列宽，刷新后保留，键盘可调整和恢复', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟用户表格')
  await installMockApi(page, 'admin')
  await page.goto('/system/users')
  const header = page.getByRole('columnheader', { name: '创建时间', exact: true })
  const handle = header.getByRole('button', { name: /调整.*列宽/ })
  await expect(handle).toBeVisible()
  const original = (await header.boundingBox())!.width
  await handle.hover()
  await page.mouse.down()
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + 84, box.y + 8)
  await page.mouse.up()
  await expect.poll(async () => (await header.boundingBox())!.width).toBeGreaterThan(original + 60)
  await page.reload()
  await expect(handle).toBeVisible()
  const stored = (await header.boundingBox())!.width
  expect(stored).toBeGreaterThan(original + 60)
  await handle.press('ArrowRight')
  await expect.poll(async () => (await header.boundingBox())!.width).toBeGreaterThan(stored)
  await handle.press('Enter')
  await expect.poll(async () => (await header.boundingBox())!.width).toBeCloseTo(original, 0)
})
