// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

export const AI_CRUD_FORMS = {} as const
export const AI_PAGE_PATHNAMES = [
  '/dashboard',
  '/system/audit-logs',
  '/system/departments',
  '/system/dicts',
  '/system/exports',
  '/system/notices',
  '/system/ops-monitor',
  '/system/params',
  '/system/roles',
  '/system/users',
  '/system/webhooks',
] as const
export const AI_PAGE_PERMISSIONS = {
  '/dashboard': 'ai:use',
  '/system/audit-logs': 'audit:read',
  '/system/departments': 'department:read',
  '/system/dicts': 'dict:read',
  '/system/exports': 'export:read',
  '/system/notices': 'notice:read',
  '/system/ops-monitor': 'ops:read',
  '/system/params': 'param:read',
  '/system/roles': 'role:read',
  '/system/users': 'user:read',
  '/system/webhooks': 'ops:read',
} as const
export const AI_PAGE_SELECTION_PERMISSIONS: Readonly<
  Partial<Record<(typeof AI_PAGE_PATHNAMES)[number], string>>
> = {
  '/system/notices': 'notice:read',
  '/system/users': 'user:write',
}
export const AI_KEYWORD_SEARCH_PATHNAMES: ReadonlySet<(typeof AI_PAGE_PATHNAMES)[number]> = new Set(
  [
    '/system/audit-logs',
    '/system/departments',
    '/system/dicts',
    '/system/notices',
    '/system/params',
    '/system/roles',
    '/system/users',
    '/system/webhooks',
  ],
)
export const AI_STATUS_SEARCH_PATHNAMES: ReadonlySet<(typeof AI_PAGE_PATHNAMES)[number]> = new Set([
  '/system/users',
])
