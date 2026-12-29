import { expect, test } from '@playwright/test'

import { ADMIN_PROFILE, installMockApi } from './fixtures/mock-api'

test('联系邮箱按契约校验并规范化，连续新建重置，英文编辑可明确清空', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟写入核对用户表单请求')
  await installMockApi(page, 'admin')
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: { ...ADMIN_PROFILE, permissions: [...ADMIN_PROFILE.permissions, 'user:write'] },
      },
    }),
  )
  await page.route('**/api/rpc/admin/users/list', (route) =>
    route.fulfill({
      json: {
        json: {
          items: [
            {
              ...ADMIN_PROFILE.user,
              departmentId: null,
              isSuperAdmin: true,
              mustChangePassword: false,
              roleIds: [],
              departmentIds: [],
              memberships: [],
              roleBindings: [],
              roleCodes: [],
            },
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        },
      },
    }),
  )
  const emails: unknown[] = []
  await page.route('**/api/rpc/admin/users/{create,update}', (route) => {
    const { json } = route.request().postDataJSON()
    emails.push(json.email)
    return route.fulfill({ json: { json: { id: ADMIN_PROFILE.user.id } } })
  })

  await page.goto('/system/users')
  await page.getByRole('button', { name: '新建用户' }).click()
  const dialog = page.getByRole('dialog', { name: '新建用户' })
  await dialog.getByRole('textbox', { name: '姓名' }).fill('测试用户')
  await dialog.getByRole('textbox', { name: '登录账号' }).fill('email_check')
  await dialog.getByRole('button', { name: '随机生成' }).click()
  const email = dialog.getByRole('textbox', { name: '联系邮箱' })
  const submit = dialog.getByRole('button', { name: '保存并继续创建' })
  const longest = `${'A'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(56)}.test`
  expect(longest).toHaveLength(254)
  async function expectRejected(bad: string) {
    await email.fill(bad)
    await submit.click()
    await expect(email).toHaveAttribute('aria-invalid', 'true')
    expect(emails).toEqual([])
  }
  await expectRejected('   ')
  await expectRejected(longest + 'x')
  await email.fill(`  ${longest}  `)
  await submit.click()
  await expect(email).toHaveValue('')
  expect(emails).toEqual([longest.toLowerCase()])
  await dialog.getByRole('button', { name: '取消' }).click()

  await page.getByRole('button', { name: '切换语言' }).click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await page
    .getByRole('row', { name: /admin@verluma.dev/ })
    .getByRole('button', { name: 'Edit' })
    .click()
  const edit = page.getByRole('dialog', { name: 'Edit user' })
  const address = edit.getByRole('textbox', { name: 'Contact email' })
  await expect(address).toHaveValue(ADMIN_PROFILE.user.email)
  await address.clear()
  await edit.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(edit).toBeHidden()
  expect(emails).toEqual([longest.toLowerCase(), null])
})
