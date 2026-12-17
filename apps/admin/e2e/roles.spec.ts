import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('编辑角色时回填已有值，新建时使用空表单', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用固定角色响应验证表单回填')
  await installMockApi(page, 'admin')
  await page.goto('/system/roles')

  const edit = page.getByRole('row', { name: /super_admin/ }).getByRole('button', { name: '编辑' })
  const editDialog = page.getByRole('dialog', { name: '编辑角色' })
  await edit.click()
  await expect(editDialog.getByRole('textbox', { name: '角色编码' })).toHaveValue('super_admin')
  await expect(editDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('超级管理员')
  await expect(editDialog.getByRole('textbox', { name: '描述说明' })).toHaveValue(
    '拥有平台全部权限',
  )
  await expect(
    editDialog.getByRole('checkbox', { name: '选择权限点 department:read' }),
  ).toBeChecked()
  await editDialog.getByRole('textbox', { name: '角色名称' }).fill('未保存的名称')
  await editDialog.getByRole('button', { name: '取消', exact: true }).click()

  const discard = page.getByRole('alertdialog', { name: '放弃未保存的修改？' })
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await expect(editDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('未保存的名称')
  await page.keyboard.press('Escape')
  await discard.getByRole('button', { name: '放弃修改' }).click()

  await page.getByRole('button', { name: '新建角色' }).click()
  const createDialog = page.getByRole('dialog', { name: '新建角色' })
  await expect(createDialog.getByRole('textbox', { name: '角色编码' })).toHaveValue('')
  await expect(createDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('')
  await createDialog.getByRole('button', { name: '取消', exact: true }).click()

  await edit.click()
  await expect(editDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('超级管理员')
  await editDialog.getByRole('textbox', { name: '角色名称' }).fill('改动')
  await editDialog.getByRole('textbox', { name: '角色名称' }).fill('超级管理员')
  await editDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(editDialog).toBeHidden()
  await expect(discard).toBeHidden()
})

test('保存角色失败时保留输入，并聚焦服务端返回的错误字段', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟的服务端校验错误')
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/roles/create', (route) =>
    route.fulfill({
      status: 400,
      json: {
        json: {
          defined: false,
          code: 'VALIDATION_ERROR',
          message: '请求参数校验失败',
          data: { issues: [{ path: ['code'], message: '角色编码已被占用' }] },
        },
      },
    }),
  )
  await page.goto('/system/roles')
  await page.getByRole('button', { name: '新建角色' }).click()
  const dialog = page.getByRole('dialog', { name: '新建角色' })
  const code = dialog.getByRole('textbox', { name: '角色编码' })
  const name = dialog.getByRole('textbox', { name: '角色名称' })
  await code.fill('auditor')
  await name.fill('审计员')
  await name.press('Meta+Enter')
  await expect(dialog.getByText('角色编码已被占用')).toBeVisible()
  await expect(code).toBeFocused()
  await expect(name).toHaveValue('审计员')
  await code.fill('auditor_v2')
  await expect(dialog.getByText('角色编码已被占用')).toBeHidden()
})
