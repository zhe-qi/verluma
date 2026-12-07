import type { ModuleManifest } from '#shared/module-manifest'

import { departmentScopeStrategy } from './scope-strategy.ts'

export const moduleManifest = {
  id: 'departments',
  contributes: { scopeStrategy: departmentScopeStrategy },
} satisfies ModuleManifest
