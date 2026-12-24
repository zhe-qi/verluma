import { Layer } from 'effect'

import type { DelegationCheck } from '#features/proposals/ports'
import { ExternalAuthority } from '#infra/external-authority'
import { makeExternalOAuth } from '#infra/external-oauth'
import type { ModuleManifest } from '#shared/module-manifest'

import { delegationCheckLayer } from './service.ts'

export const moduleManifest = {
  id: 'external',
  files: [
    'apps/api/src/features/external/**',
    'apps/api/src/features/external-dicts/**',
    'apps/api/src/features/external-notices/**',
    'apps/api/src/features/**/external.ts',
    'apps/api/src/http/plugins/external.plugin*.ts',
    'apps/api/src/http/plugins/external-auth*.ts',
    'apps/api/src/infra/external*.ts',
    'libs/db/src/schema/external*.ts',
    'libs/db/src/external.test.ts',
    'libs/contract/src/domains/external-dicts/**',
    'libs/contract/src/domains/external-notices/**',
    'libs/contract/src/extensions/external-audit.installed.ts',
    'apps/admin/src/config/external.installed.ts',
    'apps/admin/src/config/external-notices.installed.ts',
    'apps/admin/src/features/system/dicts/external-handoff.ts',
    'apps/admin/src/features/system/notices/external-handoff.ts',
    'apps/admin/src/config/oauth.installed.ts',
    'apps/admin/src/features/auth/oauth/**',
    'apps/admin/src/routes/(auth)/oauth/**',
    'apps/admin/e2e/external-*.spec.ts',
  ],
  contributes: {
    auth: makeExternalOAuth,
    layers: [(env) => Layer.merge(ExternalAuthority.layer(env), delegationCheckLayer)],
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/external.plugin.ts')).externalPlugin(app, options),
    ],
  },
} satisfies ModuleManifest<ExternalAuthority | DelegationCheck>
