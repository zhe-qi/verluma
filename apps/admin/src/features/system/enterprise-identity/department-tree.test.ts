import { expect, it } from 'vitest'

import { indexDepartments, indexMembers, visibleDepartments } from './department-tree'

it('折叠跳过整棵子树，搜索仍能找到后代，缺失上级及草稿映射保留顺序', () => {
  const { rows, missing } = indexDepartments(
    [
      { externalId: 'A', parentId: null },
      { externalId: 'B', parentId: 'A' },
      { externalId: 'C', parentId: 'B', name: 'Team' },
      { externalId: 'D', parentId: 'A' },
      { externalId: 'E', parentId: 'unknown' },
    ],
    [{ externalId: 'F', departmentId: 'local' }],
  )
  expect([...missing]).toEqual(['F'])
  const collapsed = new Set(['A', 'B'])
  const ids = (query = '') =>
    visibleDepartments(rows, collapsed, query).map(({ item }) => item.externalId)
  expect(ids()).toEqual(['A', 'E', 'F'])
  expect(ids('team')).toEqual(['C'])
  collapsed.delete('A')
  expect(ids()).toEqual(['A', 'B', 'D', 'E', 'F'])
  collapsed.clear()
  expect(ids()).toEqual(['A', 'B', 'C', 'D', 'E', 'F'])
})

it('深层组织不依赖递归，末尾子树也能折叠', () => {
  const { rows } = indexDepartments(
    Array.from({ length: 10000 }, (_, i) => ({
      externalId: String(i),
      parentId: i ? String(i - 1) : null,
    })),
    [],
  )
  expect(rows.at(-1)?.depth).toBe(9999)
  expect(visibleDepartments(rows, new Set(['1']), '')).toHaveLength(2)
})

it('多部门成员按原顺序展示，重复任职不重复列出', () => {
  const member = {
    subjectId: 'm1',
    departmentIds: ['A', 'A', 'B'],
    primaryId: null,
    leaderDepartmentIds: [],
    status: 'active' as const,
    roleIds: [],
  }
  const second = { ...member, subjectId: 'm2', departmentIds: ['B'] }
  const members = indexMembers([member, second])
  expect(members.get('A')).toEqual([member])
  expect(members.get('B')).toEqual([member, second])
})
