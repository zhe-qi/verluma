import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'external-dicts',
  registry: { bindings: ['admin:external'] },
  deps: ['external', 'dicts'],
  contributes: {},
} satisfies ModuleManifest
