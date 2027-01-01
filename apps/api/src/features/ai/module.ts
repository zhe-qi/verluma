import process from 'node:process'

import { Effect, Layer } from 'effect'

// module:context-engine
import { memoryTasks, personalMemoryLayer } from '#features/context-engine/ai.service'
// endmodule
import { AiService } from '#infra/ai/ai.layer'
import { AiEnvService, parseAiEnv } from '#infra/ai/env'
import { AiCapabilityRegistry, createAiCapabilityRegistry } from '#shared/ai/capabilities'
import type { ModuleManifest } from '#shared/module-manifest'
import { toError } from '#shared/to-error'

import { createFeatureAiCapabilities } from '../../composition/ai-capabilities.gen.ts'
import { auditArchiveFields, outsideAiRetention } from './repo.ts'

const capabilities = createAiCapabilityRegistry(createFeatureAiCapabilities())

export const moduleManifest: ModuleManifest<AiService | AiEnvService | AiCapabilityRegistry> = {
  id: 'ai',
  registry: { bindings: ['admin:ai'], provider: 'ai' },
  files: [
    '.agents/skills/extend-ai-capability/SKILL.md',
    'apps/api/src/features/ai/**',
    'apps/api/src/features/ai-runs/**',
    'apps/api/src/features/ai-disable/**',
    'apps/api/src/testing/ai-pilot/**',
    'libs/contract/src/domains/ai/**',
    'libs/db/src/schema/ai*.ts',
    'apps/api/src/features/**/ai.ts',
    'apps/api/src/features/**/ai.{logic,repo,service,test}.ts',
    'apps/api/src/features/**/!(external)/skills/*/SKILL.md',
    'apps/admin/src/components/ui/{bubble,input-group,item,message-scroller,message,trace,dropdown-menu-radio}.tsx',
    'apps/api/src/http/ai-*.ts',
    'apps/api/src/http/plugins/ai.plugin*.ts',
    'apps/api/src/shared/ai/**',
    'apps/api/src/infra/ai/**',
    'apps/admin/src/features/ai/**',
    'apps/admin/src/features/ai-audit/**',
    // module:context-engine
    'apps/admin/src/features/context-engine/step-evidence*.tsx',
    'libs/db/src/schema/context-engine-memory*.ts',
    'apps/api/src/infra/context-engine/hindsight*.ts',
    'apps/api/src/features/context-engine/memory.test.ts',
    // endmodule
    'apps/admin/src/components/ai-elements/**',
    'apps/admin/src/routes/_authenticated/ai-agent.tsx',
    'apps/admin/src/routes/_authenticated/audit/ai.tsx',
    'apps/admin/e2e/ai-*.spec.ts',
    'scripts/ai/ai-eval*',
  ],
  guardExempt: ['ai_conversations', 'ai_tool_executions'],
  contributes: {
    httpPlugins: [
      async (app, options) =>
        (await import('../../http/plugins/ai.plugin.ts')).aiPlugin(app, options),
    ],
    // module:context-engine
    tasks: memoryTasks,
    // endmodule
    layers: [
      (env) =>
        Layer.unwrap(
          Effect.gen(function* () {
            const aiEnv = yield* Effect.try({
              try: () => parseAiEnv({ ...process.env, NODE_ENV: env.NODE_ENV }),
              catch: toError,
            })
            return Layer.mergeAll(
              // module:context-engine
              personalMemoryLayer(env),
              // endmodule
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
        return outsideAiRetention(days === null ? null : now.subtract({ hours: days * 24 }), now)
      }),
      archiveFields: auditArchiveFields,
    },
  },
}
