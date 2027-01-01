import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'csv',
  files: [
    'apps/api/src/features/csv/**',
    'apps/api/src/infra/csv.ts',
    'apps/api/src/infra/csv-*.ts',
    'libs/csv/**',
  ],
} satisfies ModuleManifest
