import { type ModuleManifest } from '#shared/module-manifest'

import { getImportTaskBucketsRepo } from './repo.ts'
import { presignImportResourceDownload } from './service.ts'

export const moduleManifest = {
  id: 'imports',
  deps: ['resources'],
  contributes: {
    resourceDownloaders: [
      { purpose: 'import_error_report', download: presignImportResourceDownload },
    ],
    dashboardMetrics: { asyncTasks: getImportTaskBucketsRepo },
  },
} satisfies ModuleManifest
