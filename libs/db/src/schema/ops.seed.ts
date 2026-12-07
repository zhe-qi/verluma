export const opsAuditExample = {
  resourceType: 'ops_cache',
  action: 'ops:cache_invalidate',
  before: { authzVer: 3 },
  after: { authzVer: 4 },
} as const
