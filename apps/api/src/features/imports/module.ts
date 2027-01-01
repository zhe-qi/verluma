import { type ModuleManifest } from '#shared/module-manifest'

import { getImportTaskBucketsRepo } from './repo.ts'
import { presignImportResourceDownload } from './service.ts'

export const moduleManifest = {
  id: 'imports',
  registry: { adminFeature: 'exports' },
  files: [
    'apps/api/src/features/imports/**',
    'libs/contract/src/domains/imports/**',
    'libs/db/src/schema/imports*.ts',
  ],
  deps: ['resources'],
  contributes: {
    resourceDownloaders: [
      { purpose: 'import_error_report', download: presignImportResourceDownload },
    ],
    dashboardMetrics: { asyncTasks: getImportTaskBucketsRepo },
  },
} satisfies ModuleManifest
