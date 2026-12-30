import assert from 'node:assert/strict'

export async function checkOps(a, { rpc, report }, state) {
  const overview = await rpc(a, 'ops/cacheOverview')
  assert.equal(overview.mode, state)
  const change = await rpc(a, 'ops/invalidateAuthzCache')
  assert.equal(change.previousVersion, overview.authzVersion)
  assert.equal(change.currentVersion, overview.authzVersion + 1)
  assert.equal((await rpc(a, 'ops/cacheOverview')).authzVersion, change.currentVersion)
  report('运维缓存状态和权限缓存失效通过', state)
}
