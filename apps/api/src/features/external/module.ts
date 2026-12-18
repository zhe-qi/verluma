import { Layer } from 'effect'

import type { DelegationCheck } from '#features/proposals/ports'
import { ExternalAuthority } from '#infra/external-keycloak'
import type { ModuleManifest } from '#shared/module-manifest'

import { delegationCheckLayer } from './service.ts'

export const moduleManifest = {
  id: 'external',
  deps: ['dicts'],
  files: [
    'apps/api/src/features/external/**',
    'apps/api/src/features/**/external.ts',
    'apps/api/src/http/plugins/external.plugin*.ts',
    'apps/api/src/infra/external*.ts',
    'libs/contract/src/domains/external/**',
    'libs/contract/src/extensions/external-audit.installed.ts',
    'apps/admin/src/config/external.installed.ts',
    'apps/admin/e2e/external-*.spec.ts',
  ],
  contributes: {
    layers: [(env) => delegationCheckLayer.pipe(Layer.provideMerge(ExternalAuthority.layer(env)))],
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/external.plugin.ts')).externalPlugin(app, options),
    ],
  },
} satisfies ModuleManifest<ExternalAuthority | DelegationCheck>
