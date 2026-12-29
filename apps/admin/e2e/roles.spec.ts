import { expect, test } from '@playwright/test'

import type { Role } from '@verluma/contract'
import { isPermission } from '@verluma/contract/permissions'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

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

test('按权限点配置范围，重新打开后可恢复继承，取消授权同步清除覆盖', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用可回读的固定角色验证创建和修改请求')
  await installMockApi(page, 'admin')
  const saved: Role[] = []
  const requests: unknown[] = []
  await page.route('**/api/rpc/admin/roles/list', (route) =>
    route.fulfill({
      json: {
        json: {
          items: saved.slice(-1),
          pagination: { page: 1, pageSize: 20, total: saved.length ? 1 : 0, totalPages: 1 },
        },
      },
    }),
  )
  await page.route('**/api/rpc/admin/roles/{create,update}', (route) => {
    const { json } = route.request().postDataJSON()
    requests.push(json)
    const role: Role = {
      id: crypto.randomUUID(),
      isSystem: false,
      ...saved.at(-1),
      ...json,
    }
    saved.push(role)
    return route.fulfill({ json: { json: role } })
  })
  await page.goto('/system/roles')
  await page.getByRole('button', { name: '新建角色', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: '角色编码' }).fill('scoped')
  await dialog.getByRole('textbox', { name: '角色名称' }).fill('用户维护')
  const read = dialog.getByRole('checkbox', { name: '选择权限点 user:read' })
  const write = dialog.getByRole('checkbox', { name: '选择权限点 user:write' })
  const advanced = dialog.getByRole('button', { name: /按权限点设置范围/ })
  const readScope = dialog.getByRole('combobox', { name: 'user:read 的数据范围' })
  const writeScope = dialog.getByRole('combobox', { name: 'user:write 的数据范围' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await read.click()
  await expect(readScope).toBeHidden()
  await advanced.press('Enter')
  await expect(readScope).toHaveText('继承默认（仅本人）')
  await expect(writeScope).toBeHidden()
  await write.click()
  await readScope.click()
  await page.getByRole('option', { name: '全部数据', exact: true }).click()
  await expect(page.getByRole('listbox')).toBeHidden()
  const overrides: Role['scopeOverrides'] = [
    { permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] },
  ]
  if (isPermission('department:read')) {
    await writeScope.click()
    await page.getByRole('option', { name: '自定义部门', exact: true }).click()
    await save.click()
    await expect(dialog.getByText(/请为每项自定义范围选择/)).toBeVisible()
    expect(saved).toHaveLength(0)
    await dialog.getByRole('checkbox', { name: /总公司 HQ/ }).click()
    overrides.push({
      permission: 'user:write',
      dataScope: 'CUSTOM',
      customDepartmentIds: [ADMIN_PROFILE.department.id],
    })
  } else {
    await writeScope.click()
    await expect(page.getByRole('option', { name: '自定义部门' })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
  await save.click()
  await expect(dialog).toBeHidden()
  expect(saved[0]).toMatchObject({
    dataScope: 'SELF_ONLY',
    permissions: ['user:read', 'user:write'],
    scopeOverrides: overrides,
  })
  const row = page.getByRole('row', { name: /scoped/ })
  await row.getByRole('button', { name: `单独设置 ${overrides.length} 项` }).click()
  await expect(page.getByText('user:read', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await row.getByRole('button', { name: '编辑' }).click()
  await dialog.getByRole('textbox', { name: '描述说明' }).fill('仅改说明')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(requests[1]).toEqual({ id: saved[0]?.id, name: '用户维护', description: '仅改说明' })
  await row.getByRole('button', { name: '编辑' }).click()
  await advanced.click()
  await expect(readScope).toHaveText('全部数据')
  if (overrides.length > 1) {
    await expect(dialog.getByRole('checkbox', { name: /总公司 HQ/ })).toBeChecked()
  }
  await readScope.click()
  await page.getByRole('option', { name: /继承默认/ }).click()
  await write.click()
  await expect(writeScope).toBeHidden()
  await write.click()
  await expect(writeScope).toHaveText('继承默认（仅本人）')
  await write.click()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(requests[2]).toMatchObject({
    id: saved[0]?.id,
    permissions: ['user:read'],
    scopeOverrides: [],
  })
  await expect(row.getByRole('button', { name: /单独设置/ })).toHaveCount(0)
})

test('部门角色指出不可分配的全局权限，移除后提示消失', async ({ page }) => {
  test.skip(!isPermission('department:read'), '未安装部门模块')
  await installMockApi(page, 'admin')
  await page.goto('/system/roles')
  await page.getByRole('button', { name: '新建角色', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: '新建角色' })
  await dialog.getByRole('textbox', { name: '角色编码' }).fill('department_reader')
  await dialog.getByRole('textbox', { name: '角色名称' }).fill('部门只读')
  await dialog.getByRole('combobox', { name: '默认数据范围' }).click()
  await page.getByRole('option', { name: '仅本部门', exact: true }).click()
  const global = dialog.getByRole('checkbox', { name: '选择权限点 role:read' })
  await global.click()
  const warning = dialog.getByRole('alert').filter({ hasText: 'role:read' })
  await expect(warning).toBeVisible()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.getByText(/部门角色不能包含全局权限/)).toBeVisible()
  await global.click()
  await expect(warning).toBeHidden()
})
