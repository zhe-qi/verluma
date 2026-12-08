import { resolve } from 'node:path'

import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'apps/admin/src'),
    },
  },
  test: {
    globalSetup: './apps/admin/vitest.setup.ts',
    exclude: [...configDefaults.exclude, 'apps/admin/src/**/*.browser.test.{ts,tsx}'],
    include: [
      'scripts/ai-eval.test.mjs',
      'scripts/oxlint-verluma-plugin.test.mjs',
      'libs/*/src/**/*.test.ts',
      'apps/api/dev/**/*.test.ts',
      'apps/api/src/**/*.test.ts',
      'apps/admin/src/**/*.test.{ts,tsx}',
    ],
  },
})
