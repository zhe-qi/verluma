import { resolve } from 'node:path'

import { configDefaults, defineConfig } from 'vitest/config'

import { validatedTestEnv } from './scripts/dev/test-env.ts'

export default defineConfig(() => ({
  envDir: false as const,
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'apps/admin/src'),
    },
  },
  test: {
    // 多个 PGlite 实例同时初始化容易超时，默认并发与 CI 保持一致。
    maxWorkers: 2,
    env: validatedTestEnv(import.meta.dirname),
    globalSetup: './apps/admin/vitest.setup.ts',
    exclude: [...configDefaults.exclude, 'apps/admin/src/**/*.browser.test.{ts,tsx}'],
    include: [
      'scripts/ai/ai-eval.test.mjs',
      'scripts/ai/ai-eval-dialogues.test.mjs',
      'scripts/oxlint-verluma-plugin.test.mjs',
      'scripts/verify/arch.test.mjs',
      'libs/*/src/**/*.test.ts',
      'apps/api/dev/**/*.test.ts',
      'apps/api/src/**/*.test.ts',
      'apps/admin/src/**/*.test.{ts,tsx}',
    ],
  },
}))
