import type { ModuleManifest } from '#shared/module-manifest'

import { departmentApprovalOrganization } from './provisioning.ts'
import { departmentScopeStrategy } from './scope-strategy.ts'

export const moduleManifest = {
  id: 'departments',
  files: [
    'apps/api/src/features/departments/**',
    'libs/contract/src/domains/departments/**',
    'libs/db/src/schema/departments*.ts',
    'apps/admin/src/config/departments.installed.ts',
    'apps/admin/src/features/system/departments/**',
    'apps/admin/src/routes/_authenticated/system/departments.tsx',
  ],
  contributes: {
    scopeStrategy: departmentScopeStrategy,
    approvalOrganization: departmentApprovalOrganization,
  },
} satisfies ModuleManifest
