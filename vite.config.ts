import { defineConfig, loadEnv } from 'vite-plus'

import packageJson from './package.json' with { type: 'json' }

const { scripts } = packageJson
const testServicePrefixes = ['VERLUMA_TEST_', 'VERLUMA_AUTH_TEST_', 'VERLUMA_AI_TEST_']
const hasTestServices = Object.values(
  loadEnv('test', import.meta.dirname, testServicePrefixes),
).some(Boolean)

export default defineConfig({
  run: {
    tasks: {
      'check:static:graph': {
        command: 'node --eval ""',
        dependsOn: [
          'check:registry',
          'check:types',
          'check:admin:types',
          'check:lint',
          'check:format',
          'check:knip',
        ],
        cache: false,
      },
      'check:graph': {
        command: scripts.test,
        // 测试的全局准备会重写管理台消息，等静态检查读取完成后再启动。
        dependsOn: ['check:static:graph'],
        // 数据库和 Redis 的内容不会随文件缓存更新。
        cache: hasTestServices ? false : { env: ['CI', 'VITEST_MAX_WORKERS'] },
      },
      'check:types': {
        command: 'tsc --noEmit',
      },
      'check:registry': {
        command: scripts['gen:check'],
      },
      'check:lint': {
        command: scripts.lint,
        dependsOn: ['check:messages'],
      },
      'check:format': {
        command: scripts['format:check'],
      },
      'check:admin:types': {
        command: 'pnpm exec tsc -b --noEmit',
        cwd: 'apps/admin',
        dependsOn: ['check:messages'],
      },
      'check:messages': {
        command: 'pnpm run i18n:compile',
        cwd: 'apps/admin',
        cache: {
          input: [{ auto: true }, '!apps/admin/src/paraglide/**'],
          output: [{ auto: true }, 'apps/admin/src/paraglide/**'],
        },
      },
      'check:knip': {
        command: scripts.knip,
        dependsOn: ['check:messages'],
      },
    },
  },
  staged: {
    '*.{ts,tsx,mts,cts,js,mjs}': ['vp lint -c .oxlintrc.json', 'vp fmt -c .oxfmtrc.json --check'],
  },
})
