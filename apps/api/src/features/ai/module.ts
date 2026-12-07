import process from 'node:process'

import { Effect, Layer } from 'effect'

import { AiEnvService, parseAiEnv } from '#infra/ai-env'
import { AiService } from '#infra/ai.layer'
import { AiCapabilityRegistry, createAiCapabilityRegistry } from '#shared/ai-capabilities'
import type { ModuleManifest } from '#shared/module-manifest'

import { createFeatureAiCapabilities } from '../../composition/ai-capabilities.gen.ts'
import { auditArchiveFields, outsideAiRetention } from './repo.ts'

const capabilities = createAiCapabilityRegistry(createFeatureAiCapabilities())

export const moduleManifest: ModuleManifest<AiService | AiEnvService | AiCapabilityRegistry> = {
  id: 'ai',
  contributes: {
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/ai.plugin.ts')).aiPlugin(app, options),
    ],
    layers: [
      (env) =>
        Layer.unwrap(
          Effect.gen(function* () {
            const aiEnv = yield* Effect.try({
              try: () => parseAiEnv({ ...process.env, NODE_ENV: env.NODE_ENV }),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            })
            return Layer.mergeAll(
              AiService.layer(aiEnv),
              Layer.succeed(AiEnvService, aiEnv),
              Layer.succeed(AiCapabilityRegistry, capabilities),
            )
          }),
        ),
    ],
    auditRetention: {
      eligibleForDeletion: Effect.fnUntraced(function* (now) {
        const days = yield* capabilities.resolveRetentionDays()
        return outsideAiRetention(now.subtract({ hours: days * 24 }))
      }),
      archiveFields: auditArchiveFields,
    },
  },
}
