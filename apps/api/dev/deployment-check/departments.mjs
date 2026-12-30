import assert from 'node:assert/strict'

export async function checkDepartments(a, { rpc, report }) {
  const depts = await rpc(a, 'departments/list', { status: 'active', limit: 1 })
  const dept =
    depts.items[0] ??
    (await rpc(a, 'departments/create', {
      code: 'ISOLATED',
      name: '验收测试',
      status: 'active',
      sortOrder: 0,
    }))
  assert.ok(dept.code)
  report('启用部门查询通过')
  return dept.code
}
