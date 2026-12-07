import { type ModuleManifest } from '#shared/module-manifest'

import { getExportTaskBucketsRepo } from './repo.ts'
import { presignExportResourceDownload } from './service.ts'

export const moduleManifest = {
  id: 'exports',
  deps: ['resources'],
  contributes: {
    resourceDownloaders: [{ purpose: 'export_artifact', download: presignExportResourceDownload }],
    dashboardMetrics: { asyncTasks: getExportTaskBucketsRepo },
  },
} satisfies ModuleManifest
