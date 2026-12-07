import type { ModuleManifest } from '#shared/module-manifest'

import { enhancePublicDictMcp } from './mcp.ts'

export const moduleManifest = {
  id: 'dicts',
  contributes: {
    mcpEnhancers: [enhancePublicDictMcp],
  },
} satisfies ModuleManifest
