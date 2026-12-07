import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'a2a',
  deps: ['exports', 'dicts'],
  contributes: {
    httpPlugins: [
      async (app, options) => (await import('./a2a.plugin.ts')).a2aPlugin(app, options),
    ],
  },
} satisfies ModuleManifest
