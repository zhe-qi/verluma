import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'external-notices',
  registry: { bindings: ['admin:external-notices'] },
  deps: ['external', 'notices'],
  contributes: {},
} satisfies ModuleManifest
