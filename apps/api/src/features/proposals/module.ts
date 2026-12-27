import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'proposals',
  registry: { bindings: ['admin:proposals'] },
} satisfies ModuleManifest
