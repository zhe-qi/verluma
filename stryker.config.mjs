import { mutationTargets } from './scripts/codegen/mutation-scope.ts'

/**
 * Stryker 只变异纯逻辑，按目标选择单测、属性测试和必要的关联测试。
 * - apps/api/src/features 下的 logic.ts 和 ai.logic.ts
 * - apps/api/src/shared/data-scope/plan.ts：行级数据权限与防提权纯逻辑（安全关键）
 * - libs/contract/src/core 下的契约原语：金额 / 分页 / 错误码
 *
 * 运行方式：
 * - `pnpm mutation`：根据相对 `HEAD` 的变更选择目标
 * - `pnpm mutation:all`：对所有目标运行，增量缓存由命令入口按范围隔离
 */
const targets = mutationTargets()
const config = {
  $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner', './scripts/codegen/mutation-timing.mjs'],
  // Vitest 只转译。避免改写未变异文件，保证 TypeScript 快照与沙箱源码一致。
  disableTypeChecks: false,
  vitest: {
    configFile: 'scripts/codegen/mutation.vitest.mjs',
    related: false,
  },
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  timeoutMS: 30_000,
  concurrency: 2,
  mutate: [...targets.keys()],
  testFiles: [...new Set([...targets.values()].flat())],
  reporters: ['timing', 'clear-text', 'progress', 'json', 'html'],
  jsonReporter: {
    fileName: 'reports/mutation.json',
  },
  htmlReporter: {
    fileName: 'reports/mutation.html',
  },
  thresholds: {
    high: 90,
    low: 70,
    break: 0,
  },
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
}

export default config
