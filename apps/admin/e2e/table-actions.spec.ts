import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('窄屏横向滚动时操作列固定在表格右侧', async ({ page }) => {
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
  await table.evaluate((container) => {
    container.scrollLeft = 0
  })
  await editButton.click()
  await expect(page.getByRole('dialog', { name: '编辑系统参数' })).toBeVisible()
})
