import type { ModuleManifest } from '#shared/module-manifest'

import { getWebhookTaskBucketStatsRepo } from './repo.ts'

export const moduleManifest = {
  id: 'ops',
  files: [
    'apps/api/src/features/ops/**',
    'libs/contract/src/domains/ops/**',
    'libs/db/src/schema/ops*.ts',
    'apps/admin/src/config/ops.installed.ts',
    'apps/admin/src/components/ui/card-sections.tsx',
    'apps/admin/src/features/system/ops-monitor/**',
    'apps/admin/src/features/system/webhooks/**',
    'apps/admin/src/routes/_authenticated/system/ops-monitor.tsx',
    'apps/admin/src/routes/_authenticated/system/webhooks.tsx',
  ],
  contributes: {
    dashboardMetrics: {
      asyncTasks: getWebhookTaskBucketStatsRepo,
    },
  },
} satisfies ModuleManifest
