import assert from 'node:assert/strict'

export async function checkApprovals(a, { rpc, report }, departmentCode, transfers) {
  const catalog = await rpc(a, 'approvals/catalog', {})
  assert.equal(catalog.organizationLeader, Boolean(departmentCode))
  assert.equal(
    catalog.adapters.some((item) => item.businessType === 'export.users.full'),
    transfers,
  )
  report('审批目录、组织能力和导出适配器通过')
}
