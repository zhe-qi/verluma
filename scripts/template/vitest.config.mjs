import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    tags: [{ name: 'preset', description: '独立安装并构建整套派生预设' }],
    include: ['scripts/template/*.test.mjs'],
    testTimeout: 900_000,
    hookTimeout: 120_000,
  },
})
