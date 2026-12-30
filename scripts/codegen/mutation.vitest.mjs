import process from 'node:process'

import { defineConfig } from 'vitest/config'

import { testEnvPrefixes } from '../dev/test-env.ts'

// 具体文件由 Stryker 的 testFiles 指定。无需管理台文案生成或外部测试库。
export default defineConfig({
  envDir: false,
  test: {
    env: Object.fromEntries(
      Object.keys(process.env)
        .filter((key) => testEnvPrefixes.some((prefix) => key.startsWith(prefix)))
        .map((key) => [key, '']),
    ),
    include: ['apps/api/src/**/*.test.ts', 'libs/contract/src/**/*.test.ts'],
  },
})
