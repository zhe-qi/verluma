import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'external-dicts',
  deps: ['external', 'dicts'],
  contributes: {},
} satisfies ModuleManifest
