import { expect, test, type Page } from '@playwright/test'

import { installMockApi, type MockRole } from './fixtures/mock-api'

const firstDict = { id: '0195b4e2-0000-7000-8000-000000000302', code: 'region', name: '地区' }
const secondDict = { id: '0195b4e2-0000-7000-8000-000000000303', code: 'channel', name: '渠道' }

async function openDicts(page: Page, role: MockRole = 'admin') {
  await installMockApi(page, role)
  if (role === 'member') {
    await page.context().clearCookies({ name: 'verluma_mock_role' })
  }
  await page.route('**/api/rpc/admin/dicts/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { page: number; pageSize: number }
    }
    const fixtures = input.page === 1 ? [firstDict, secondDict] : [secondDict]
    const items = fixtures.map((dict) => ({
      ...dict,
      status: 'active',
      description: null,
      sortOrder: 0,
      isPublic: false,
      createdAt: '2026-11-25T00:00:00Z',
      updatedAt: '2026-11-25T00:00:00Z',
    }))
    await route.fulfill({
      json: {
        json: {
          items,
          pagination: {
            page: input.page,
            pageSize: input.pageSize,
            total: input.pageSize + 1,
            totalPages: 2,
          },
        },
      },
    })
  })
  await page.goto('/system/dicts')
  await expect(page.getByRole('row', { name: /region/ })).toBeVisible({ timeout: 10_000 })
}

test.describe('字典类型键盘操作', () => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控字典数据与权限')

  test('J/K 移动焦点，Enter 打开当前字典，C 打开新建弹窗', async ({ page }) => {
    await openDicts(page)
    const firstRow = page.getByRole('row', { name: /region/ })
    const secondRow = page.getByRole('row', { name: /channel/ })
    const createDialog = page.getByRole('dialog', { name: '新建数据字典' })

    await page.locator('body').dispatchEvent('keydown', { key: 'c', isComposing: true })
    await expect(createDialog).toHaveCount(0)
    await page.keyboard.press('j')
    await expect(firstRow).toBeFocused()
    await expect(firstRow).toHaveAttribute('aria-current', 'true')
    await page.keyboard.press('j')
    await expect(secondRow).toBeFocused()
    await page.keyboard.press('k')
    await expect(firstRow).toBeFocused()

    const [request] = await Promise.all([
      page.waitForRequest('**/api/rpc/admin/dicts/listItems'),
      page.keyboard.press('Enter'),
    ])
    expect(request.postDataJSON()).toMatchObject({ json: { dictTypeId: firstDict.id } })
    const drawer = page.getByRole('dialog', { name: '字典项 · 地区' })
    await expect(drawer).toBeVisible()
    await page.keyboard.press('c')
    await page.keyboard.press('Control+k')
    await expect(createDialog).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: '快捷搜索' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()

    const search = page.getByPlaceholder('搜索字典编码或名称...')
    await search.pressSequentially('jkc')
    await search.press('Enter')
    await expect(search).toHaveValue('jkc')
    await expect(createDialog).toHaveCount(0)
    await expect(drawer).toHaveCount(0)
    await expect(firstRow).not.toHaveAttribute('aria-current', 'true')
    await search.blur()
    await page.keyboard.press('c')
    await expect(createDialog).toBeVisible()
  })

  test('命令面板可用键盘新建与编辑，翻页清空选中项', async ({ page }) => {
    await openDicts(page)
    const palette = page.getByRole('dialog', { name: '快捷搜索' })
    await page.keyboard.press('Control+k')
    await expect(palette).toBeVisible()
    await page.keyboard.press('Control+k')
    await expect(palette).toBeHidden()
    await page.keyboard.press('Control+k')
    await expect(palette.getByRole('option', { name: '新建字典类型' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await page.keyboard.press('Enter')
    const createDialog = page.getByRole('dialog', { name: '新建数据字典' })
    await expect(createDialog).toBeVisible()
    await createDialog.getByRole('button', { name: '取消' }).click()
    await expect(createDialog).toBeHidden()

    await page.keyboard.press('j')
    await page.keyboard.press('j')
    const secondRow = page.getByRole('row', { name: /channel/ })
    await expect(secondRow).toBeFocused()
    await page.keyboard.press('Control+k')
    await expect(palette.getByRole('option', { name: '打开字典项 · 渠道' })).toBeVisible()
    await page.keyboard.press('e')
    const commandInput = palette.getByPlaceholder('搜索页面或输入指令...')
    await expect(commandInput).toBeFocused()
    await expect(commandInput).toHaveValue('e')
    // 鼠标停在列表内，键入后列表收缩，离开事件不能清除键盘选中项。
    const list = palette.getByRole('listbox')
    await list.hover()
    await commandInput.fill('编辑字典类型')
    await page.mouse.move(0, 0)
    await expect(palette.getByRole('option', { name: '编辑字典类型' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await page.keyboard.press('Enter')
    const editDialog = page.getByRole('dialog', { name: '编辑数据字典' })
    await expect(editDialog).toBeVisible()
    await expect(editDialog.getByLabel('字典名称')).toHaveValue('渠道')
    await editDialog.getByRole('button', { name: '取消' }).click()
    await expect(editDialog).toBeHidden()

    await page.getByRole('button', { name: '第 2 页' }).click()
    await expect(page.getByRole('row', { name: /region/ })).toHaveCount(0)
    await expect(secondRow).not.toHaveAttribute('aria-current', 'true')
    await page.keyboard.press('Control+k')
    await expect(palette.getByRole('option', { name: '新建字典类型' })).toBeVisible()
    await expect(palette.getByRole('option', { name: /打开字典项|编辑字典类型/ })).toHaveCount(0)
  })

  test('只读用户可以打开字典项，命令面板仍可跳转到其他页面', async ({ page }) => {
    await openDicts(page, 'member')
    await page.keyboard.press('c')
    await expect(page.getByRole('dialog', { name: '新建数据字典' })).toHaveCount(0)

    await page.keyboard.press('j')
    await page.keyboard.press('Control+k')
    const palette = page.getByRole('dialog', { name: '快捷搜索' })
    await expect(palette.getByRole('option', { name: /新建字典类型|编辑字典类型/ })).toHaveCount(0)
    await palette.getByRole('option', { name: '打开字典项 · 地区' }).click()
    const drawer = page.getByRole('dialog', { name: '字典项 · 地区' })
    await expect(drawer).toBeVisible()
    await drawer.getByRole('button', { name: '关闭' }).click()
    await expect(drawer).toBeHidden()

    await page.keyboard.press('Control+k')
    await palette.getByRole('option', { name: /系统参数/ }).click()
    await expect(page).toHaveURL(/\/system\/params$/)
    await page.keyboard.press('Control+k')
    await expect(palette).toBeVisible()
    await expect(palette.getByRole('option', { name: /打开字典项/ })).toHaveCount(0)
  })
})
