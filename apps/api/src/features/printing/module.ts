import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'printing',
  files: [
    'apps/api/src/features/printing/**',
    'apps/api/src/http/plugins/printing.plugin*.ts',
    'libs/typst/**',
    'scripts/dev/printing-bench.mjs',
    'libs/contract/src/extensions/printing-audit.installed.ts',
    'libs/contract/src/domains/printing/**',
    'apps/admin/src/config/printing.installed.ts',
    'apps/admin/src/features/printing/**',
    'apps/admin/e2e/printing.spec.ts',
  ],
  contributes: {
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/printing.plugin.ts')).printingPlugin(app, options),
    ],
  },
} satisfies ModuleManifest
