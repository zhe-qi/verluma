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

  await page.getByRole('button', { name: '新建角色' }).click()
  const createDialog = page.getByRole('dialog', { name: '新建角色' })
  await expect(createDialog.getByRole('textbox', { name: '角色编码' })).toHaveValue('')
  await expect(createDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('')
  await createDialog.getByRole('button', { name: '取消', exact: true }).click()

  await edit.click()
  await expect(editDialog.getByRole('textbox', { name: '角色名称' })).toHaveValue('超级管理员')
})
