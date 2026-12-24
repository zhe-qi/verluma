import { resolve } from 'node:path'

import { loadEnv } from 'vite-plus'
import { configDefaults, defineConfig } from 'vitest/config'

import { testEnvPrefixes } from './scripts/dev/test-env.ts'

export default defineConfig(({ mode }) => ({
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'apps/admin/src'),
    },
  },
  test: {
    env: loadEnv(mode, import.meta.dirname, testEnvPrefixes),
    globalSetup: './apps/admin/vitest.setup.ts',
    exclude: [...configDefaults.exclude, 'apps/admin/src/**/*.browser.test.{ts,tsx}'],
    include: [
      'scripts/ai-eval.test.mjs',
      'scripts/ai-eval-dialogues.test.mjs',
      'scripts/oxlint-verluma-plugin.test.mjs',
      'libs/*/src/**/*.test.ts',
      'apps/api/dev/**/*.test.ts',
      'apps/api/src/**/*.test.ts',
      'apps/admin/src/**/*.test.{ts,tsx}',
    ],
  },
}))
