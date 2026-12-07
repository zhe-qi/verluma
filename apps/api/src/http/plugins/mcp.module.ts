import type { ModuleManifest } from '#shared/module-manifest'

export const moduleManifest = {
  id: 'mcp',
  contributes: {
    httpPlugins: [
      async (app, options) => (await import('./mcp.plugin.ts')).mcpPlugin(app, options),
    ],
  },
} satisfies ModuleManifest
