import { existsSync } from 'node:fs'

import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('用户表单定位错误，连续新建后清空密码，重复提交仅写入一次', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '通过模拟接口控制写入时机')
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
      },
    }),
  )
  let writes = 0
  const gate = Promise.withResolvers<void>()
  await page.route('**/api/rpc/admin/users/create', async (route) => {
    writes++
    await gate.promise
    await route.fulfill({ json: { json: { id: '0195b4e2-0000-7000-8000-000000000210' } } })
  })
  await page.goto('/system/users')
  await page.getByRole('button', { name: '新建用户' }).click()
  const dialog = page.getByRole('dialog', { name: '新建用户' })
  const name = dialog.getByRole('textbox', { name: '姓名' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await name.press('Control+Enter')
  await expect(name).toBeFocused()
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await name.fill('测试用户')
  await dialog.getByRole('textbox', { name: '登录账号' }).fill('new_user')
  await dialog.getByRole('button', { name: '随机生成' }).click()
  await dialog.getByRole('button', { name: '保存并继续创建' }).click()
  await expect.poll(() => writes).toBe(1)
  await expect(save).toBeDisabled()
  await dialog.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit())
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  gate.resolve()
  await expect(name).toHaveValue('')
  await expect(name).toBeFocused()
  await expect(dialog.locator('input[type="password"]')).toHaveValue('')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
  expect(writes).toBe(1)
})

test('连续创建子部门时保留上级部门，关闭空白表单无需二次确认', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定组织与模拟写入')
  test.skip(
    !existsSync(new URL('../src/app/modules/departments.installed.ts', import.meta.url)),
    '未安装部门模块',
  )
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/departments/create', (route) =>
    route.fulfill({ json: { json: { id: '0195b4e2-0000-7000-8000-000000003013' } } }),
  )
  await page.goto('/system/departments')
  await page
    .getByRole('row', { name: /总公司/ })
    .getByRole('button', { name: '新增子部门' })
    .click()
  const dialog = page.getByRole('dialog', { name: '新建组织部门' })
  const code = dialog.getByRole('textbox', { name: '部门编码' })
  const parent = dialog.getByRole('combobox', { name: '上级部门' })
  await expect(parent).toHaveValue('总公司（HQ）')
  await code.fill('qa')
  await dialog.getByRole('textbox', { name: '部门名称' }).fill('质量组')
  await dialog.getByRole('button', { name: '保存并继续创建' }).click()
  await expect(code).toHaveValue('')
  await expect(code).toBeFocused()
  await expect(parent).toHaveValue('总公司（HQ）')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
})
