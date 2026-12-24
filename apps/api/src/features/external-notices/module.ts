import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'external-notices',
  deps: ['external', 'notices'],
  contributes: {},
} satisfies ModuleManifest
