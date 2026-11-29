import { expect, test } from '@playwright/test'

import type { DepartmentTreeItem } from '@verluma/contract'

import { installMockApi } from './fixtures/mock-api'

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
    leaderUserId: null,
    leaderUserName: null,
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
