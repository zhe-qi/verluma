import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['scripts/tests/*.test.mjs'],
    testTimeout: 900_000,
    hookTimeout: 120_000,
  },
})
