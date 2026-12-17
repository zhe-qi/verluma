import { expect, test } from 'vitest'

import { readListSearch, usersPageInput, validateListSearch } from './list-search'

const departmentId = '0195b4e2-0000-7000-8000-000000000401'

test('列表导航单独校验每项条件，忽略无效分页和越界排序', () => {
  const search = validateListSearch.parse({
    page: 1_000_001,
    pageSize: 101,
    keyword: '  管理  ',
    sortBy: 'email',
    sortOrder: 'asc',
    departmentId: 'invalid',
    status: 'active',
  })
  expect(usersPageInput(readListSearch(search), true)).toEqual({
    page: 1,
    pageSize: 20,
    keyword: '管理',
    status: 'active',
  })
})

test('分页继承默认筛选，显式清空后不再套用；无部门模块时不会发送归属标识', () => {
  const defaults = { status: 'disabled', departmentId } as const
  const search = readListSearch({ page: 3 }, defaults)
  expect(usersPageInput(search, true)).toEqual({ page: 3, pageSize: 20, ...defaults })
  expect(usersPageInput(search, false)).toEqual({ page: 3, pageSize: 20, status: 'disabled' })
  expect(usersPageInput(readListSearch({ view: 'all' }, defaults), true)).toEqual({
    page: 1,
    pageSize: 20,
  })
})

test('详情链接只参与路由，不进入用户查询', () => {
  const search = validateListSearch.parse({ detailId: departmentId, sortBy: 'name' })
  expect(search.detailId).toBe(departmentId)
  expect(usersPageInput(readListSearch(search), true)).toEqual({
    page: 1,
    pageSize: 20,
    sortBy: 'name',
    sortOrder: 'desc',
  })
})
