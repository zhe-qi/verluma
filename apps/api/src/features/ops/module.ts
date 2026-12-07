import type { ModuleManifest } from '#shared/module-manifest'

import { getWebhookTaskBucketStatsRepo } from './repo.ts'

export const moduleManifest = {
  id: 'ops',
  contributes: {
    dashboardMetrics: {
      asyncTasks: getWebhookTaskBucketStatsRepo,
    },
  },
} satisfies ModuleManifest
