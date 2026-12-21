import { Layer } from 'effect'

import { CsvService } from '#infra/csv'
import { ProposalExports } from '#shared/controlled-export'
import { type ModuleManifest } from '#shared/module-manifest'

import { fullUserExportApprovalRegistration } from './provisioning.ts'
import { getExportTaskBucketsRepo } from './repo.ts'
import { presignExportResourceDownload, proposalExports } from './service.ts'

export const moduleManifest = {
  id: 'exports',
  files: [
    'apps/api/src/features/exports/**',
    'libs/excelize/**',
    'libs/csv/**',
    'apps/api/src/infra/csv*.ts',
    'apps/api/src/infra/spreadsheet*.ts',
    'apps/api/src/infra/xlsx-preflight*.ts',
    'apps/api/src/infra/transfer-policy*.ts',
    'libs/contract/src/domains/exports/**',
    'libs/db/src/schema/exports*.ts',
    'apps/api/src/http/plugins/a2a.*',
    'libs/contract/src/extensions/export-audit.installed.ts',
    'apps/admin/src/config/exports.installed.ts',
    'apps/admin/src/features/system/exports/**',
    'apps/admin/src/routes/_authenticated/system/exports.tsx',
    'scripts/dev/smoke-export.ts',
  ],
  deps: ['resources'],
  contributes: {
    layers: [() => Layer.merge(CsvService.layer, Layer.succeed(ProposalExports, proposalExports))],
    approvalBusinessAdapters: [fullUserExportApprovalRegistration],
    resourceDownloaders: [{ purpose: 'export_artifact', download: presignExportResourceDownload }],
    dashboardMetrics: { asyncTasks: getExportTaskBucketsRepo },
  },
} satisfies ModuleManifest<ProposalExports | CsvService>
