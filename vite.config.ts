import { defineConfig } from 'vite-plus'

import packageJson from './package.json' with { type: 'json' }
import { readTestEnv } from './scripts/dev/test-env.ts'

const { scripts } = packageJson
const hasOptionalTests = Object.values(readTestEnv(import.meta.dirname)).some(Boolean)

// TypeScript 7 原生进程读取的源码可能漏出自动跟踪范围。两种工作目录都以仓库根为基准。
function typecheckCache(...apps: ('api' | 'admin')[]) {
  const inputs = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig*.json',
    'vite*.config.ts',
    '.oxfmtrc.json',
    'libs/*/{package.json,*.ts,src/**}',
    'scripts/**/*.{ts,mjs}',
    ...apps.map(
      (app) =>
        `apps/${app}/{package.json,tsconfig*.json,*.ts,src/**,messages/*.json,project.inlang/*.ts}`,
    ),
  ]
  return {
    input: [{ auto: true }, ...inputs.map((pattern) => ({ pattern, base: 'workspace' as const }))],
  }
}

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
          'check:arch',
          'check:format',
          'check:knip',
        ],
        cache: false,
      },
      'check:graph': {
        command: scripts.test,
        // 消息编译和类型检查共用生成目录，等静态检查读完再启动单测。
        dependsOn: ['check:static:graph'],
        // 外部服务的状态和本次负载测量都不能从文件缓存恢复。
        cache: hasOptionalTests ? false : { env: ['CI', 'VITEST_MAX_WORKERS'] },
      },
      'check:types': {
        command: 'tsc --noEmit',
        cache: typecheckCache('api'),
      },
      'check:registry': {
        command: scripts['gen:check'],
      },
      'check:lint': {
        command: scripts.lint,
        dependsOn: ['check:messages'],
      },
      'check:arch': {
        command: scripts.arch,
        dependsOn: ['check:messages'],
        cache: typecheckCache('api', 'admin'),
      },
      'check:format': {
        command: scripts['format:check'],
      },
      'check:admin:types': {
        command: 'pnpm exec tsc -b --noEmit',
        cwd: 'apps/admin',
        dependsOn: ['check:messages'],
        cache: typecheckCache('admin'),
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
