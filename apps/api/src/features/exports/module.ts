import { Layer } from 'effect'

import { CsvService } from '#infra/table-capabilities'
import { ProposalExports } from '#shared/controlled-export'
import { type ModuleManifest } from '#shared/module-manifest'

import { fullUserExportApprovalRegistration } from './provisioning.ts'
import { getExportTaskBucketsRepo } from './repo.ts'
import { presignExportResourceDownload, proposalExports } from './service.ts'

export const moduleManifest = {
  id: 'exports',
  registry: { bindings: ['admin:exports', 'contract:export-audit'] },
  files: [
    '.agents/skills/data-transfer/SKILL.md',
    'apps/api/src/features/exports/**',
    'apps/api/src/infra/transfer-sheet.ts',
    'apps/api/src/infra/table-capabilities*.ts',
    'apps/api/src/infra/transfer-policy*.ts',
    'libs/contract/src/domains/exports/**',
    'libs/db/src/schema/exports*.ts',
    'apps/api/src/http/plugins/a2a.*',
    'apps/admin/src/features/system/exports/**',
    'apps/admin/src/routes/_authenticated/system/exports.tsx',
    'scripts/dev/smoke-export.ts',
  ],
  deps: ['resources'],
  contributes: {
    layers: [
      (env) =>
        Layer.merge(CsvService.live(env.APP_ROLE), Layer.succeed(ProposalExports, proposalExports)),
    ],
    approvalBusinessAdapters: [fullUserExportApprovalRegistration],
    resourceDownloaders: [{ purpose: 'export_artifact', download: presignExportResourceDownload }],
    dashboardMetrics: { asyncTasks: getExportTaskBucketsRepo },
  },
} satisfies ModuleManifest<ProposalExports | CsvService>
