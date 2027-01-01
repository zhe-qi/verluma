import type { EnterpriseInspection, EnterpriseMapping } from '@verluma/contract'

export type Department = EnterpriseInspection['departments'][number]
type Member = EnterpriseInspection['members'][number]

export interface DepartmentRow {
  item: Department
  depth: number
  group: boolean
  position: number
  siblings: number
  searchId: string
  searchName: string
  end: number
}

// 保留映射中暂不可见的部门。可见范围从子部门开始时，缺少上级的节点作为根展示。
export function indexDepartments(
  items: readonly Department[] | undefined,
  mappings: EnterpriseMapping['departments'],
) {
  const departments = new Map(items?.map((item) => [item.externalId, item]))
  const missing = new Set<string>()
  for (const { externalId } of mappings) {
    if (!departments.has(externalId)) {
      departments.set(externalId, { externalId, parentId: null })
      missing.add(externalId)
    }
  }
  const children = Map.groupBy(departments.values(), ({ parentId }) =>
    parentId && departments.has(parentId) ? parentId : null,
  )
  // 先序排列使每个子树占用连续区间。回到同层时记录上一个子树的结束位置。
  const rows: DepartmentRow[] = []
  const ancestors: DepartmentRow[] = []
  const roots = children.get(null) ?? []
  const stack = roots
    .map((item, index) => ({ item, depth: 0, position: index + 1, siblings: roots.length }))
    .reverse()
  while (stack.length) {
    const { item, depth, position, siblings } = stack.pop()!
    while (ancestors.length > depth) {
      ancestors.pop()!.end = rows.length
    }
    const branch = children.get(item.externalId)
    const row = {
      item,
      group: Boolean(branch),
      depth,
      position,
      siblings,
      searchId: item.externalId.toLowerCase(),
      searchName: item.name?.toLowerCase() ?? '',
      end: rows.length + 1,
    }
    rows.push(row)
    if (branch) {
      ancestors.push(row)
      for (let i = branch.length - 1; i >= 0; i--) {
        stack.push({ item: branch[i]!, depth: depth + 1, position: i + 1, siblings: branch.length })
      }
    }
  }
  for (const row of ancestors) {
    row.end = rows.length
  }
  return { departments, missing, rows }
}

export function visibleDepartments(
  rows: DepartmentRow[],
  collapsed: ReadonlySet<string>,
  search: string,
) {
  if (search) {
    return rows.filter((row) => row.searchId.includes(search) || row.searchName.includes(search))
  }
  if (!collapsed.size) {
    return rows
  }
  const visible: DepartmentRow[] = []
  for (let i = 0; i < rows.length;) {
    const row = rows[i]!
    visible.push(row)
    i = collapsed.has(row.item.externalId) ? row.end : i + 1
  }
  return visible
}

export function indexMembers(members: readonly Member[] | undefined) {
  const byDepartment = new Map<string, Member[]>()
  for (const member of members ?? []) {
    for (const id of new Set(member.departmentIds)) {
      const group = byDepartment.get(id)
      if (group) {
        group.push(member)
      } else {
        byDepartment.set(id, [member])
      }
    }
  }
  return byDepartment
}
