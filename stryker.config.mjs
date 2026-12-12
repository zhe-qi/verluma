/**
 * Stryker 变异测试只打“毫秒级纯函数层”：
 * - apps/api/src/features 下的 logic.ts：FCIS 纯函数核心（禁止 IO / Effect）
 * - apps/api/src/shared/scope-plan.ts：行级数据权限与防提权纯逻辑（安全关键）
 * - libs/contract/src/core 下的契约原语：金额 / 分页 / 错误码
 *
 * 运行方式：
 * - `pnpm mutation`：仅变异相对 `HEAD` 变更的文件（AI 提交前推荐）
 * - `pnpm mutation:all`：按本配置全量跑（复用 `reports/stryker-incremental.json`）
 */
const config = {
  $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: {
    configFile: 'vitest.config.ts',
    related: false,
  },
  // TypeScript 7 原生编译器不再导出 parseConfigFileTextToJson，而 Stryker 10 的
  // TSConfigPreprocessor 会无条件调用它。指向一个不存在的 tsconfig 可跳过沙箱路径
  // 重写；本项目 tsconfig 全部在仓库内，无需重写。待 Stryker 支持 TS 7 后删除。
  tsconfigFile: 'stryker.tsconfig.json',
  coverageAnalysis: 'perTest',
  incremental: true,
  incrementalFile: 'reports/stryker-incremental.json',
  ignoreStatic: true,
  timeoutMS: 30_000,
  concurrency: 2,
  mutate: [
    'apps/api/src/features/**/{logic,ai.logic}.ts',
    'apps/api/src/shared/scope-plan.ts',
    'libs/contract/src/core/**/*.ts',
    '!libs/contract/src/core/**/*.test.ts',
  ],
  reporters: ['clear-text', 'progress', 'json', 'html'],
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
