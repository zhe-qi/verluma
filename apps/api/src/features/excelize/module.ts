import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'excelize',
  files: [
    'apps/api/src/features/excelize/**',
    'apps/api/src/infra/spreadsheet.ts',
    'apps/api/src/infra/workbook-*.ts',
    'libs/excelize/**',
  ],
} satisfies ModuleManifest
