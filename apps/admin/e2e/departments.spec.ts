import { expect, test } from '@playwright/test'

import type { DepartmentTreeItem } from '@verluma/contract'

import { ADMIN_PROFILE, installMockApi, MEMBER_PROFILE } from './fixtures/mock-api'

function departmentItem(
  code: string,
  name: string,
  id: string,
  parentId: string | null,
  hasChildren: boolean,
): DepartmentTreeItem {
  return {
    id,
    parentId,
    code,
    name,
    ancestors: parentId ? `/${parentId}` : '/',
    sortOrder: 0,
    status: 'active',
    leaders: [],
    createdAt: '2026-11-25T00:00:00Z',
    updatedAt: '2026-11-25T00:00:00Z',
    hasChildren,
  }
}

test('部门树只请求已展开的分支，支持全局搜索、分支重试和缓存复用', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '需要可控制的部门接口响应和请求记录')
  await installMockApi(page)
  const root = departmentItem('ROOT', '根部门', '0195b4e2-0000-7000-8000-000000003001', null, true)
  const child = departmentItem(
    'CHILD',
    '直属部门',
    '0195b4e2-0000-7000-8000-000000003002',
    root.id,
    true,
  )
  const leaf = departmentItem(
    'LEAF',
    '深层部门',
    '0195b4e2-0000-7000-8000-000000003003',
    child.id,
    false,
  )
  const requestedParents: Array<string | undefined> = []
  const searchTerms: Array<string | undefined> = []
  let leafDeleted = false

  await page.route('**/api/rpc/admin/departments/listLevel', async (route) => {
    const { json } = route.request().postDataJSON() as { json: { parentId?: string } }
    const parentId = json.parentId
    requestedParents.push(parentId)
    if (parentId === root.id && requestedParents.filter((id) => id === root.id).length === 1) {
      await route.fulfill({
        status: 500,
        json: { json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: '测试加载失败' } },
      })
      return
    }
    const departments = leafDeleted ? [root, { ...child, hasChildren: false }] : [root, child, leaf]
    const items = departments.filter((item) => (item.parentId ?? undefined) === parentId)
    await route.fulfill({ json: { json: { items } } })
  })
  await page.route('**/api/rpc/admin/departments/list', async (route) => {
    const { json } = route.request().postDataJSON() as {
      json: { keyword?: string; limit?: number; cursor?: { id: string } }
    }
    searchTerms.push(json.keyword)
    const { hasChildren: _hasChildren, ...hit } = leaf
    expect(json.limit).toBe(50)
    const found = json.keyword === leaf.name && !leafDeleted
    if (json.cursor) {
      expect(json.cursor.id).toBe(leaf.id)
      await route.fulfill({
        json: {
          json: {
            items: [{ ...hit, id: '0195b4e2-0000-7000-8000-000000003004', name: '第二页结果' }],
          },
        },
      })
      return
    }
    await route.fulfill({
      json: {
        json: {
          items: found ? [hit] : [],
          nextCursor: found
            ? { id: hit.id, ancestors: hit.ancestors, sortOrder: hit.sortOrder }
            : undefined,
        },
      },
    })
  })
  await page.route('**/api/rpc/admin/departments/remove', async (route) => {
    const { json } = route.request().postDataJSON() as { json: { id: string } }
    expect(json.id).toBe(leaf.id)
    leafDeleted = true
    await route.fulfill({ json: { json: { id: json.id, deleted: true } } })
  })

  await page.goto('/system/departments')
  const rootRow = page.getByRole('row').filter({ hasText: root.name })
  const childRow = page.getByRole('row').filter({ hasText: child.name })
  const leafRow = page.getByRole('row').filter({ hasText: leaf.name })
  const expand = '展开子部门'
  await expect(rootRow.getByRole('button', { name: expand })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await expect(childRow).toHaveCount(0)
  expect(requestedParents).toEqual([undefined])
  expect(searchTerms).toEqual([])

  await page.getByRole('textbox', { name: '搜索部门编码或名称...' }).fill(leaf.name)
  await expect(leafRow).toBeVisible()
  expect(searchTerms).toEqual([leaf.name])
  await page.getByRole('button', { name: '加载更多' }).click()
  await expect(page.getByRole('row').filter({ hasText: '第二页结果' })).toBeVisible()
  await expect(leafRow).toBeVisible()
  await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0)
  expect(requestedParents).toEqual([undefined])
  await page.getByRole('button', { name: '清空搜索' }).click()
  await expect(rootRow).toBeVisible()
  await expect(leafRow).toHaveCount(0)

  await rootRow.getByRole('button', { name: expand }).click()
  await rootRow.getByRole('button', { name: '子部门加载失败，重试' }).click()
  await expect(childRow).toBeVisible()
  await expect(leafRow).toHaveCount(0)
  expect(requestedParents).toEqual([undefined, root.id, root.id])

  await childRow.getByRole('button', { name: expand }).click()
  await expect(leafRow).toBeVisible()
  await expect(leafRow.getByRole('button', { name: expand })).toHaveCount(0)
  expect(requestedParents).toEqual([undefined, root.id, root.id, child.id])

  await rootRow.getByRole('button', { name: '收起子部门' }).click()
  await expect(childRow).toHaveCount(0)
  await rootRow.getByRole('button', { name: expand }).click()
  await expect(childRow).toBeVisible()
  await expect(leafRow).toHaveCount(0)
  await childRow.getByRole('button', { name: expand }).click()
  await expect(leafRow).toBeVisible()
  expect(requestedParents).toEqual([undefined, root.id, root.id, child.id])

  await leafRow.getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('button', { name: '确认删除' }).click()
  await expect(leafRow).toHaveCount(0)
  await expect(childRow.getByRole('button', { name: /^(收起|展开)子部门$/ })).toHaveCount(0)
})

test('方向键导航部门树，快捷指令使用当前行作为父部门或编辑对象', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用可控的父子部门')
  await installMockApi(page)
  const root = departmentItem('RD', '研发部', '0195b4e2-0000-7000-8000-000000003011', null, true)
  const child = departmentItem(
    'QA',
    '质量组',
    '0195b4e2-0000-7000-8000-000000003012',
    root.id,
    false,
  )
  const parents: Array<string | undefined> = []
  await page.route('**/api/rpc/admin/departments/listLevel', async (route) => {
    const { json } = route.request().postDataJSON() as { json: { parentId?: string } }
    parents.push(json.parentId)
    await route.fulfill({
      json: { json: { items: json.parentId === root.id ? [child] : [root] } },
    })
  })

  await page.goto('/system/departments')
  const rootRow = page.getByRole('row', { name: /研发部/ })
  const childRow = page.getByRole('row', { name: /质量组/ })
  await expect(rootRow).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(rootRow).toBeFocused()
  expect(parents).toEqual([undefined])
  await page.keyboard.press('ArrowRight')
  await expect(childRow).toBeVisible()
  await expect(rootRow).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(childRow).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(rootRow).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(childRow).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(rootRow).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(childRow).toHaveCount(0)

  const palette = page.getByRole('dialog', { name: '快捷搜索' })
  await page.keyboard.press('Meta+f')
  await palette.getByRole('option', { name: '在研发部下新建子部门', exact: true }).click()
  const createDialog = page.getByRole('dialog', { name: '新建组织部门' })
  await expect(createDialog.getByRole('combobox', { name: '上级部门' })).toHaveValue('研发部（RD）')
  await createDialog.getByRole('button', { name: '取消' }).click()
  await expect(createDialog).toBeHidden()

  await rootRow.getByRole('button', { name: '展开子部门' }).click()
  await childRow.getByText('质量组', { exact: true }).click()
  await page.keyboard.press('Control+f')
  await palette.getByRole('option', { name: '编辑质量组', exact: true }).click()
  const editDialog = page.getByRole('dialog', { name: '编辑组织部门' })
  await expect(editDialog.getByLabel('部门名称')).toHaveValue(child.name)
  await editDialog.getByRole('button', { name: '取消' }).click()
  await expect(editDialog).toBeHidden()
  expect(parents).toEqual([undefined, root.id])

  const search = page.getByRole('textbox', { name: '搜索部门编码或名称...' })
  await search.fill('总公司')
  await expect(page.getByRole('row', { name: /总公司/ })).toBeVisible()
  await search.press('ArrowDown')
  await expect(search).toBeFocused()
  await page.keyboard.press('Control+f')
  await expect(palette).toBeVisible()
  await expect(palette.getByRole('option', { name: /研发部|质量组/ })).toHaveCount(0)
})

test('部门只读用户能选择行，快捷搜索隐藏部门写操作', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用只读部门权限')
  await installMockApi(page, 'member')
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({ json: { json: { ...MEMBER_PROFILE, permissions: ['department:read'] } } }),
  )
  await page.goto('/system/departments')
  const row = page.getByRole('row', { name: /总公司/ })
  await expect(row).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(row).toBeFocused()
  await page.keyboard.press('Control+f')
  const palette = page.getByRole('dialog', { name: '快捷搜索' })
  await expect(palette).toBeVisible()
  await expect(palette.getByRole('option', { name: /新建.*部门|编辑.*总公司/ })).toHaveCount(0)
})

test('仅调整部门排序时不回写旧负责人和其他字段', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用模拟接口核对部门更新字段')
  await installMockApi(page)
  const root = {
    ...departmentItem('RD', '研发部', '0195b4e2-0000-7000-8000-000000003011', null, false),
    leaders: [{ id: '0195b4e2-0000-7000-8000-000000003012', name: '原负责人' }],
  }
  await page.route('**/api/rpc/admin/departments/listLevel', (route) =>
    route.fulfill({ json: { json: { items: [root] } } }),
  )
  const changes: unknown[] = []
  await page.route('**/api/rpc/admin/departments/update', (route) => {
    changes.push(route.request().postDataJSON().json)
    return route.fulfill({ json: { json: { ...root, sortOrder: 20 } } })
  })
  await page.goto('/system/departments')
  const edit = page.getByRole('row', { name: /研发部/ }).getByRole('button', { name: '编辑' })
  const dialog = page.getByRole('dialog', { name: '编辑组织部门' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await edit.click()
  await dialog.getByLabel('排序').fill('20')
  await dialog.getByLabel('排序').fill('0')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(changes).toEqual([])
  await edit.click()
  await dialog.getByLabel('排序').fill('20')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(changes).toEqual([{ id: root.id, sortOrder: 20 }])
  await edit.click()
  const leaders = dialog.getByRole('toolbar', { name: '部门负责人' })
  const search = leaders.getByRole('combobox', { name: '部门负责人' })
  const original = leaders.getByRole('button', { name: '移除负责人 原负责人' })
  await expect(original).toBeVisible()
  await search.click()
  const admin = page.getByRole('option', { name: /系统超管/ })
  await admin.click()
  await expect(admin).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await expect(original).toBeVisible()
  await expect(leaders.getByRole('button', { name: '移除负责人 系统超管' })).toBeVisible()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(changes[1]).toEqual({
    id: root.id,
    leaderUserIds: [root.leaders[0]!.id, ADMIN_PROFILE.user.id],
  })
  await edit.click()
  await original.click()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(changes[2]).toEqual({ id: root.id, leaderUserIds: [] })
})
