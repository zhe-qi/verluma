import { Layer } from 'effect'

import { AiService } from '#infra/ai.layer'
import { AiCapabilityRegistry } from '#shared/ai-capabilities'
import type { ModuleManifest } from '#shared/module-manifest'

import { createFeatureAiCapabilities } from '../../composition/ai-capabilities.gen.ts'

export const moduleManifest: ModuleManifest<AiService | AiCapabilityRegistry> = {
  id: 'ai',
  contributes: {
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/ai.plugin.ts')).aiPlugin(app, options),
    ],
    layers: [
      (env) =>
        Layer.mergeAll(
          AiService.layer(env),
          AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
        ),
    ],
  },
}
