import { Effect, Layer } from 'effect'

import { CsvService } from '#infra/csv'
import { deploymentBudget, transferPolicy } from '#infra/transfer-policy'
import { type ModuleManifest } from '#shared/module-manifest'

import { getImportTaskBucketsRepo } from './repo.ts'
import { presignImportResourceDownload, buildImportTemplate } from './service.ts'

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
    layers: [
      () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            if (!deploymentBudget()) {
              return
            }
            const policy = yield* transferPolicy('imports')
            yield* buildImportTemplate('csv', policy)
            yield* buildImportTemplate('xlsx', policy)
          }),
        ).pipe(Layer.provide(CsvService.layer)),
    ],
    resourceDownloaders: [
      { purpose: 'import_error_report', download: presignImportResourceDownload },
    ],
    dashboardMetrics: { asyncTasks: getImportTaskBucketsRepo },
  },
} satisfies ModuleManifest
