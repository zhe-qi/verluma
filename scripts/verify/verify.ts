import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
  isBindingOutput,
  readDomainIndex,
  registryOutputPaths,
  templateOutputPaths,
} from '@verluma/registry-plugin'

import { errorMessage, runScript, tryAsync } from '../effect-script.ts'
import { compareDebt, describeDebt } from './debt.ts'
import { impactedTests } from './test-impact.ts'
import { readUnitSummary, runCheck } from './verify-report.ts'

type Change = { path: string; status: 'A' | 'M' | 'D' }

function changesSince(base: string): Change[] {
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)
  // HEAD 覆盖暂存与工作区，同一文件只验证最终落盘内容。空仓库按新增文件处理。
  const unborn =
    base === 'HEAD' &&
    spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' }).status !== 0
  const paths = new Set([
    ...git(
      ...(unborn
        ? ['ls-files', '--cached', '-z']
        : ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', base, '--']),
    ),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
  ])
  const previous = new Set(
    unborn ? [] : git('ls-tree', '-r', '--name-only', '-z', '--end-of-options', base),
  )
  return [...paths]
    .sort()
    .map((path) => ({ path, status: !existsSync(path) ? 'D' : previous.has(path) ? 'M' : 'A' }))
}

const isDocumentation = (path: string) =>
  /\.mdx?$|^llms\.txt$|component-manifest\.json$|^docs\/audits\//.test(path)

type DomainIndex = Awaited<ReturnType<typeof readDomainIndex>>

const outputs = new Set<string>([
  ...registryOutputPaths,
  ...Object.values(templateOutputPaths),
  'apps/admin/src/routeTree.gen.ts',
])

const isRegistryOrRoute = (path: string) => outputs.has(path) || isBindingOutput(path)

// 只合并随业务源码更新的已知产物。独立改产物、删除和未知文件仍按原路径验证。
function testInputs(changes: Change[]) {
  const source = changes.some(
    ({ path, status }) =>
      status !== 'D' &&
      !isRegistryOrRoute(path) &&
      /^(?:apps\/api\/src\/features|apps\/admin\/src\/(?:features|routes)|libs\/(?:contract\/src\/domains|db\/src\/schema))\/.+\.tsx?$/.test(
        path,
      ) &&
      !/\.(?:test|spec|gen)\.tsx?$/.test(path),
  )
  return source
    ? changes.filter(({ path, status }) => status === 'D' || !isRegistryOrRoute(path))
    : changes
}

function supplementalUiTests(has: (pattern: RegExp) => boolean) {
  // 这些页面和交互跨越业务切片。浏览器用例单独补选，不参与根单测范围判定。
  const uiChecks = [
    [
      /^apps\/admin\/src\/features\/system\/users\/assign-roles-dialog\.tsx$/,
      'e2e/table-actions.spec.ts',
    ],
    [/^apps\/admin\/src\/features\/_example\/watermark\.tsx$/, 'e2e/watermark.spec.ts'],
    [
      /^apps\/admin\/src\/components\/layout\/mobile-header-actions\.tsx$/,
      'e2e/mobile-header.spec.ts',
    ],
    [
      /^apps\/admin\/src\/features\/settings\//,
      'src/features/settings/settings-modal.browser.test.tsx',
      'e2e/settings.spec.ts',
    ],
    [
      /^apps\/admin\/src\/(?:lib\/step-up\.ts|features\/auth\/step-up-dialog\.tsx|features\/settings\/two-factor-dialogs\.tsx|stores\/auth-store\.ts)$/,
      'src/features/auth/step-up-dialog.browser.test.tsx',
    ],
    [
      /^apps\/admin\/src\/features\/auth\/(?:sign-in\/|auth-layout\.)/,
      'e2e/sign-in-motion.spec.ts',
    ],
    [
      /^apps\/admin\/src\/(?:components\/editor-dialog|features\/system\/(?:users|departments)\/index)\.tsx$/,
      'e2e/editor-dialog.spec.ts',
    ],
    [
      /^apps\/admin\/src\/(?:components\/shells\/detail-navigation\.tsx|hooks\/use-linked-detail-drawer\.ts|features\/system\/(?:audit-logs|notices|webhooks)\/index\.tsx)$/,
      'e2e/detail-navigation.spec.ts',
    ],
    [
      /^apps\/admin\/src\/(?:hooks\/use-(?:list-scroll|row-highlight)\.ts|features\/system\/(?:audit-logs|params|users)\/index\.tsx)$/,
      'e2e/list-navigation.spec.ts',
    ],
  ] as const
  return uiChecks.flatMap(([pattern, ...files]) =>
    has(pattern) ? files.map((file) => 'apps/admin/' + file) : [],
  )
}

export function plan(changes: Change[], index: DomainIndex, { local = true, quick = false } = {}) {
  const inputs = local ? testInputs(changes) : changes
  const paths = inputs.map((c) => c.path)
  const touches = (pattern: RegExp) => changes.some(({ path }) => pattern.test(path))
  const steps: string[][] = []
  const covered = new Set<string>()
  const fallbackPaths: string[] = []
  const notes: string[] = []
  for (const { path, status } of changes) {
    if (status !== 'D' && /^apps\/api\/src\/features\/[^/]+\/service\.ts$/.test(path)) {
      const test = path.replace(/\.ts$/, '.test.ts')
      if (!existsSync(test)) {
        notes.push(`未找到同目录服务测试 ${test}，请核对所选用例是否覆盖本次服务改动`)
      }
    }
  }
  if (inputs.length !== changes.length) {
    notes.push('随源码更新的生成文件保留静态校验，按源码选择业务测试')
  }
  const candidates = impactedTests(paths)
  const extraTests = candidates.filter((file) => existsSync(file))
  const unavailableTests = candidates.filter((file) => !existsSync(file))
  const has = (pattern: RegExp) => paths.some((path) => pattern.test(path))
  const template = existsSync('scripts/template/modules.mjs')
  const manifest = /^apps\/api\/src\/features\/[^/]+\/module\.ts$/
  const assembly =
    template &&
    (paths.some((path) => /(?:\/|\.)module\.ts$/.test(path) && !manifest.test(path)) ||
      has(
        /^(?:scripts\/(?:template\/|dev\/template-project\.ts)|libs\/registry-plugin\/|apps\/api\/src\/(?:composition\/|shared\/module-manifest\.ts)|apps\/admin\/src\/app\/modules\/)/,
      ))
  const code = changes
    .filter((c) => /\.[cm]?[jt]sx?$/.test(c.path) && c.status !== 'D')
    .map((c) => c.path)
  if (code.some((file) => file.startsWith('-'))) {
    throw new Error('无法传递以短横线起始的文件名，请先重命名')
  }
  if (has(/^apps\/docs\//)) {
    notes.push('文档站独立安装，本次未验证其类型和构建')
  }
  const docs = has(/\.mdx?$|^llms\.txt$|component-manifest\.json$/)
  if (has(/^scripts\/(?:agent|context|mcp|codegen|dev|verify|upgrade|experiments)\//)) {
    steps.push(['agent:check'])
  } else {
    if (
      has(/^apps\/api\/src\/features\/.+\/(?:router|(?:ai\.)?service|queries|notifications)\.ts$/)
    ) {
      steps.push(['exec', 'node', 'scripts/agent/check.ts', '--operations-only'])
    }
    if (docs) {
      steps.push(['exec', 'node', 'scripts/agent/check.ts', '--guides-only'])
    }
  }
  if (paths.every(isDocumentation)) {
    return { steps, domains: [] as string[], fallbackPaths, extraTests, unavailableTests, notes }
  }
  // module:printing
  if (
    has(/^(?:libs\/typst\/|apps\/api\/src\/(?:features\/printing\/|http\/plugins\/printing\.))/)
  ) {
    steps.push(['build:printing'])
  }
  // endmodule
  // module:exports
  // 再跑协议与 API 时必须命中本次变更的引擎。
  if (has(/^libs\/excelize\/(?:go\/|scripts\/build\.mjs$)/)) {
    steps.push(['--filter', '@verluma/excelize', 'test'])
  }
  if (
    has(
      /^libs\/csv\/(?:rust\/|scripts\/build\.mjs$|src\/(?:worker|wasm|frame|types|protocol)\.ts$)/,
    )
  ) {
    steps.push(
      ['exec', 'cargo', 'test', '--locked', '--manifest-path', 'libs/csv/rust/Cargo.toml'],
      ['--filter', '@verluma/csv', 'build'],
    )
  }
  // endmodule
  const db = touches(/^libs\/db\//)
  const contracts = touches(/^libs\/contract\/|^libs\/authz\//)
  const admin = touches(/^apps\/admin\//)
  const global = has(
    /^(?:package\.json|pnpm-|vite\.config|vitest\.config|tsconfig|\.ox|knip\.json)|\/package\.json$/,
  )
  if (assembly || global || db || contracts || changes.some((c) => c.status === 'D')) {
    steps.push(['check:static'])
  } else {
    if (touches(/^(?:apps\/(?:api|admin)|libs\/[^/]+)\/src\/|^scripts\/verify\/arch\./)) {
      steps.push(['arch'])
    }
    if (admin) {
      steps.push(['exec', 'vp', 'run', 'check:admin:types'])
    }
    if (
      touches(/^apps\/api\/|^libs\//) ||
      changes.some(
        ({ path }) => isRegistryOrRoute(path) && path !== 'apps/admin/src/routeTree.gen.ts',
      )
    ) {
      steps.push(['gen:check'], ['exec', 'vp', 'run', 'check:types'])
    }
    if (code.length) {
      steps.push(['lint', ...code])
    }
  }
  if (db) {
    steps.push(['--filter', '@verluma/db', 'db:check-ddl'])
  }
  if (contracts || assembly || has(/\/(?:router|permissions|module)\.ts$/)) {
    steps.push(['--filter', '@verluma/authz', 'authz:validate'])
  }
  const units = new Set<string>()
  const browser = new Set<string>()
  const e2e = new Set<string>()
  const targets = new Set<string>()
  const addTest = (file: string) => {
    if (file.includes('.browser.test.')) {
      browser.add(file)
    } else if (file.endsWith('.spec.ts')) {
      e2e.add(file)
    } else if (/\.test\.[cm]?[jt]sx?$/.test(file) && !file.startsWith('scripts/template/')) {
      units.add(file)
    }
  }
  for (const path of code) {
    addTest(path)
    if (units.has(path) || browser.has(path) || e2e.has(path)) {
      covered.add(path)
    }
  }
  extraTests.forEach(addTest)
  if (has(/^scripts\/verify\/arch\.ts$/)) {
    addTest('scripts/verify/arch.test.mjs')
  }
  if (has(manifest)) {
    for (const file of [
      'apps/api/src/features/slices.test.ts',
      'apps/admin/src/app/modules/module-fallbacks.test.ts',
    ]) {
      if (existsSync(file)) {
        addTest(file)
      }
    }
  }
  for (const test of supplementalUiTests(has)) {
    if (existsSync(test)) {
      addTest(test)
    } else {
      unavailableTests.push(test)
    }
  }
  const aiContribution = /^apps\/api\/src\/features\/.+\/ai(?:\.(?:repo|service|logic))?\.ts$/
  if (contracts || has(/\/router\.ts$/)) {
    for (const file of [
      'libs/contract/src/contracts.test.ts',
      'libs/authz/src/authz.test.ts',
      'apps/api/src/contract-consistency.test.ts',
    ]) {
      if (existsSync(file)) {
        addTest(file)
      }
    }
  }
  // 独立包和 MCP 应用没有切片索引，按各自实际存在的测试判断覆盖。
  const standaloneTests = {
    'libs/registry-plugin/': 'src/**/*.test.ts',
    'libs/runtime/': 'src/**/*.test.ts',
    'libs/db-comments/': 'src/**/*.test.ts',
    'apps/admin/src/mcp-apps/public-dict/': '*.browser.test.{ts,tsx}',
  }
  for (const [root, pattern] of Object.entries(standaloneTests)) {
    const changed = paths.filter((path) => path.startsWith(root))
    if (!changed.length) {
      continue
    }
    const tests = globSync(root + pattern).sort()
    if (tests.length) {
      tests.forEach(addTest)
      changed.forEach((path) => covered.add(path))
    }
  }
  // Playwright 自动运行依赖的 setup。单独选到它不能证明业务页面通过。
  const specFiles = admin
    ? globSync('apps/admin/e2e/*.spec.ts')
        .filter((file) => !file.endsWith('.setup.spec.ts'))
        .sort()
    : []
  const browserConfig = 'apps/admin/vitest.browser.config.ts'
  if (paths.includes(browserConfig)) {
    covered.add(browserConfig)
  }
  if (
    has(/^apps\/admin\/messages\/[^/]+\.json$/) &&
    specFiles.includes('apps/admin/e2e/locale.spec.ts')
  ) {
    addTest('apps/admin/e2e/locale.spec.ts')
  }
  if (
    has(/^apps\/admin\/(?:playwright\.config\.ts$|e2e\/(?:fixtures\/|.*\.setup\.spec\.ts$))/) &&
    specFiles.length
  ) {
    covered.add('apps/admin/playwright.config.ts')
    specFiles.forEach(addTest)
  }
  for (const entry of index) {
    const roots = [entry.backend, entry.contract, ...entry.frontend].filter(Boolean)
    const touched = paths.filter(
      (path) =>
        roots.some((root) => path.startsWith(root + '/')) ||
        entry.routes.includes(path) ||
        (entry.id === 'ai' &&
          (aiContribution.test(path) || path === 'apps/admin/src/stores/ai-assistant-store.ts')),
    )
    if (!touched.length) {
      continue
    }
    targets.add(entry.domain)

    const uiOnly = touched.every((path) => path.startsWith('apps/admin/'))
    if (touched.some((path) => path.startsWith('apps/admin/'))) {
      const specs = specFiles.filter((file) =>
        new RegExp('^apps/admin/e2e/' + RegExp.escape(entry.id) + '(?:-|\\.)').test(file),
      )
      const smoke = 'apps/admin/e2e/smoke.spec.ts'
      if (!specs.length && specFiles.includes(smoke)) {
        specs.push(smoke)
      }
      // 部分领域名为复数，专项文件按单数命名。已有的冒烟回退仍保留。
      if (entry.id.endsWith('s')) {
        const prefix = 'apps/admin/e2e/' + entry.id.slice(0, -1) + '-'
        specs.push(...specFiles.filter((file) => file.startsWith(prefix)))
      }
      specs.forEach(addTest)
      if (specs.length) {
        touched
          .filter((path) => path.startsWith('apps/admin/'))
          .forEach((path) => covered.add(path))
      }
    }
    for (const path of touched) {
      const ui = path.startsWith('apps/admin/')
      if (entry.tests.some((file) => ui === file.startsWith('apps/admin/'))) {
        covered.add(path)
      }
    }
    if (
      touched.every((p) => p.endsWith('/logic.ts')) &&
      entry.tests.some((p) => /\/logic(?:\.property)?\.test\.ts$/.test(p))
    ) {
      entry.tests.filter((p) => /\/logic(?:\.property)?\.test\.ts$/.test(p)).forEach(addTest)
    } else {
      entry.tests.filter((path) => !uiOnly || path.startsWith('apps/admin/')).forEach(addTest)
    }
  }
  const sharedPath =
    /^(?:libs\/(?:authz|db|contract\/src\/(?:core|extensions))\/|apps\/api\/src\/(?:shared|infra|http|composition)\/|apps\/admin\/src\/(?:app|components|lib|hooks|config)\/)/
  const shared = global || has(sharedPath)
  // 每条路径独立判断。已有其他测试不能证明未知文件也得到了覆盖。
  for (const path of paths) {
    if (
      /^(?:apps\/(?:api|admin)|libs)\/.*\.[cm]?[jt]sx?$|^scripts\/(?:ai\/|oxlint-verluma-plugin)/.test(
        path,
      ) &&
      !covered.has(path) &&
      !sharedPath.test(path) &&
      !impactedTests([path]).some((test) => units.has(test))
    ) {
      fallbackPaths.push(path)
    }
  }
  if (fallbackPaths.length) {
    steps.push(['test'])
  } else if (template && (assembly || shared)) {
    // 作用域筛选不能覆盖掉显式文件或本地已选中的跨模块测试。
    steps.push([
      'test:scope',
      '--name-status0',
      '<changes>',
      ...[...units].sort().flatMap((file) => ['--include', file]),
    ])
  } else if (shared) {
    steps.push(['test'])
  } else if (units.size) {
    steps.push(['test', ...[...units].sort()])
  }
  const allBrowser =
    paths.includes(browserConfig) || has(/^apps\/admin\/src\/(?:app|components|lib|hooks|config)\//)
  if (local && quick && (browser.size || e2e.size || allBrowser)) {
    notes.push('快速验证未运行浏览器和端到端测试，去掉 --quick 可按原计划运行')
  } else if (allBrowser) {
    steps.push(['--filter', '@verluma/admin', 'test:browser'])
  } else if (browser.size) {
    steps.push([
      '--filter',
      '@verluma/admin',
      'test:browser',
      ...[...browser].map((p) => p.slice('apps/admin/'.length)),
    ])
  }
  if (e2e.size && !(local && quick)) {
    steps.push([
      '--filter',
      '@verluma/admin',
      'test:e2e',
      ...[...e2e].map((p) => p.slice('apps/admin/'.length)),
    ])
  }
  if (assembly) {
    steps.push(['template:check', '--tagsFilter', '!preset'])
    notes.push(
      '装配矩阵由模板 PR 工作流执行，本地可按需运行 node scripts/template/verify-matrix.ts',
    )
  } else if (template) {
    const tests: string[] = []
    if (
      has(
        /^scripts\/(?:context\/context|agent\/(?:check|eval|evidence)|dev\/(?:test-env|toolchain)|verify\/(?:verify(?:-report)?|compare-tests|test-impact))\.ts$/,
      )
    ) {
      tests.push('scripts/template/agent-workflow.test.mjs')
    }
    if (has(/^scripts\/agent\/check\.ts$/)) {
      tests.push('scripts/template/agent-check.test.mjs')
    }
    if (has(/^scripts\/agent\/(?:(?:eval|evidence|exams)\.ts|exam-[\w-]+\.mjs)$/)) {
      tests.push('scripts/template/agent-exams.test.mjs')
    }
    if (
      has(
        /^scripts\/(?:context\/(?:context|operation-context|application-manifest|state-transitions)\.ts|mcp\/ts-lsp-mcp\.mjs)$/,
      )
    ) {
      tests.push('scripts/template/operation-context.test.mjs')
    }
    if (
      has(
        /^(?:scripts\/context\/(?:context|state-transitions)\.ts|libs\/contract\/src\/enums\.ts|apps\/api\/src\/features\/(?:notices|resources|exports|imports)\/(?:logic|repo)\.ts)$/,
      )
    ) {
      tests.push('scripts/template/state-transitions.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:compare-tests|test-impact|verify)\.ts$/)) {
      tests.push('scripts/template/direct-tests.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:debt|verify)\.ts$/)) {
      tests.push('scripts/template/debt.test.mjs')
    }
    if (has(/^scripts\/upgrade\/(?:upgrade(?:-catalog|-patch)?|verluma)\.ts$/)) {
      tests.push('scripts/template/upgrade.test.mjs')
    }
    if (has(/^scripts\/(?:codegen\/rename|upgrade\/verluma)\.ts$/)) {
      tests.push('scripts/template/verluma.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:(?:test-impact|verify)\.ts|ci\.mjs)$/)) {
      tests.push('scripts/template/test-scopes.test.mjs')
    }
    if (has(/^scripts\/dev\/effect-diagnostics[^/]*\.ts$/)) {
      tests.push('scripts/template/effect-diagnostics.test.mjs')
    }
    if (has(/^scripts\/(?:doctor\.ts|splinter\.sql)$/)) {
      tests.push('scripts/template/splinter.test.mjs')
    }
    if (tests.length) {
      steps.push(['template:check', ...tests])
    }
  }
  if (!template && has(/^scripts\/(?:codegen\/rename|upgrade\/(?:upgrade[^/]*|verluma))\.ts$/)) {
    notes.push('派生工程未携带模板专测，请在模板仓复核升级和改名')
  }
  if (!steps.length) {
    steps.push(['check:static'])
  }
  return { steps, domains: [...targets], fallbackPaths, extraTests, unavailableTests, notes }
}

// 每条路径用同一份源码索引单独规划，防止解释依据与实际执行分叉。
async function explain(
  changes: Change[],
  index: DomainIndex,
  scripts: boolean,
  combined: ReturnType<typeof plan>,
  retry: string[],
  quick: boolean,
) {
  const delivery = existsSync('scripts/template/delivery.ts')
    ? await import(new URL('../template/delivery.ts', import.meta.url).href)
    : null
  const inputs = new Set(testInputs(changes))
  return changes.map((change) => {
    const { path } = change
    const { domains, steps, extraTests, unavailableTests, fallbackPaths } = inputs.has(change)
      ? plan([change], index, { quick })
      : combined
    const test = steps.find(([cmd]) => cmd === 'test' || cmd === 'test:scope')
    const scope = !test
      ? 'none'
      : test[0] === 'test:scope'
        ? 'scoped'
        : test.length === 1
          ? 'all'
          : 'targeted'
    return {
      path,
      domains,
      ...(!inputs.has(change) ? { generatedWithSource: true } : {}),
      delivery: delivery?.explainTemplateFile(path) ?? null,
      unitScope: scope,
      fallback: fallbackPaths.length > 0,
      extraTests,
      unavailableTests,
      e2e: steps.find((args) => args[2] === 'test:e2e')?.slice(3) ?? [],
      checks: [
        ...(scripts ? ['scripts'] : []),
        ...steps
          .filter((args) => !args.includes('<scripts-project>'))
          .map((args) =>
            args[0] === '--filter'
              ? args[2]
              : args[0] === 'exec'
                ? args[1] === 'node'
                  ? args[2]
                  : args[1] === 'vp'
                    ? args[3]
                    : args[1]
                : args[0],
          ),
      ],
      rerun:
        change.status === 'D'
          ? null
          : !inputs.has(change)
            ? retry.filter((arg) => arg !== '--explain' && arg !== '--plan')
            : [
                'pnpm',
                'verify',
                ...(quick ? ['--quick'] : []),
                ...(scripts ? ['--scripts'] : []),
                path,
              ],
    }
  })
}

let phase = 'arguments'
const cli = {
  program: tryAsync(async () => {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        changed: { type: 'boolean' },
        quick: { type: 'boolean' },
        base: { type: 'string' },
        plan: { type: 'boolean' },
        explain: { type: 'boolean' },
        'compare-tests': { type: 'boolean' },
        scripts: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    })
    if (
      (values.changed && positionals.length) ||
      (!values.changed && !positionals.length && !values.scripts) ||
      (!values.changed && values.base)
    ) {
      throw new Error(
        '用法：pnpm verify --changed [--base <ref>] 或 pnpm verify <文件...> [--plan | --explain | --compare-tests] [--quick] [--scripts] [--json]',
      )
    }
    phase = values.changed ? 'git' : 'paths'
    const changes = values.changed
      ? changesSince(values.base ?? 'HEAD')
      : positionals.map((file) => {
          const path = relative(process.cwd(), resolve(file)).replaceAll('\\', '/')
          if (
            !path ||
            path.startsWith('../') ||
            isAbsolute(path) ||
            !existsSync(path) ||
            !statSync(path).isFile() ||
            path.startsWith('-')
          ) {
            throw new Error('无效项目文件：' + file)
          }
          return { path, status: 'M' as const }
        })
    phase = 'planning'
    const index = changes.every(({ path }) => isDocumentation(path))
      ? []
      : await readDomainIndex(process.cwd())
    // 只允许普通管理台源码走快速路径，混合改动和直接修改测试仍按原计划验证。
    const quick =
      !!values.quick &&
      !values.base &&
      changes.every(
        ({ path, status }) =>
          status !== 'D' &&
          path.startsWith('apps/admin/src/') &&
          !/\.(?:test|spec|gen)\./.test(path),
      )
    const result = plan(changes, index, { quick })
    if (values.quick && !quick) {
      result.notes.push('快速模式仅适用于本地管理台源码，本次按常规计划验证')
    }
    if (values.scripts) {
      result.steps.unshift(['exec', 'tsc', '--noEmit', '-p', '<scripts-project>'])
    }
    const planned = values.plan || values.explain || values['compare-tests']
    const comparison = values['compare-tests']
      ? await (
          await import('./compare-tests.ts')
        ).compareTests(changes, result.steps, testInputs(changes))
      : undefined
    const executions: Awaited<ReturnType<typeof runCheck>>[] = []
    const retry = ['pnpm', 'verify', ...process.argv.slice(2)]
    const explanations = values.explain
      ? await explain(changes, index, !!values.scripts, result, retry, quick)
      : undefined
    const report = {
      changes,
      ...result,
      debt: compareDebt(changes, values.base),
      completed: 0,
      status: planned ? 'planned' : 'passed',
      explanations,
      comparison,
      executions,
      failedStep: null as number | null,
      rerun: null as string[] | null,
      unitResults: null as ReturnType<typeof readUnitSummary> | null,
    }
    if (!values.json) {
      for (const line of describeDebt(report.debt)) {
        console.log(line)
      }
      if (report.unavailableTests.length) {
        console.log(
          '当前工程缺少以下关联测试，请核对安装模块或文件名\n' + report.unavailableTests.join('\n'),
        )
      }
      if (comparison !== undefined) {
        console.log(comparison ? JSON.stringify(comparison, null, 2) : '计划不含根单测，无可对照项')
      }
      if (explanations) {
        console.log(JSON.stringify(explanations, null, 2))
      }
      if (result.fallbackPaths.length) {
        console.log('以下文件缺少定向测试，运行全部单测\n' + result.fallbackPaths.join('\n'))
      }
      for (const note of result.notes) {
        console.log(note)
      }
      console.log(
        result.steps.map((step) => 'pnpm ' + step.join(' ')).join('\n') || '没有需要验证的改动',
      )
    }
    if (!planned) {
      phase = 'execution'
      const dir = mkdtempSync(join(tmpdir(), 'verluma-verify-'))
      try {
        const scripts = join(dir, 'tsconfig.json')
        if (values.scripts) {
          // verify-database 是投放至派生工程 libs/db 执行的输入，不能在原目录解析。
          writeFileSync(
            scripts,
            JSON.stringify({
              extends: resolve('tsconfig.base.json'),
              compilerOptions: {
                allowJs: true,
                checkJs: false,
                typeRoots: [resolve('node_modules/@types')],
              },
              include: [resolve('scripts/**/*.ts'), resolve('apps/api/dev/experiments/**/*.ts')],
              exclude: [resolve('scripts/template/verify-database.ts')],
            }),
          )
        }
        const diff = join(dir, 'changes')
        writeFileSync(
          diff,
          testInputs(changes)
            .map((c) => c.status + '\0' + c.path + '\0')
            .join(''),
        )
        for (const step of result.steps) {
          const args = step.map((arg) =>
            arg === '<changes>' ? diff : arg === '<scripts-project>' ? scripts : arg,
          )
          const summary = join(dir, 'vitest.json')
          const units = step[0] === 'test' || step[0] === 'test:scope'
          if (values.json && units) {
            if (step[0] === 'test:scope') {
              args.push('--report', summary)
            } else {
              args.push('--reporter=default', '--reporter=json', '--outputFile.json=' + summary)
            }
          }
          // oxlint-disable-next-line no-await-in-loop -- 每步依赖上一步成功，失败时立即停止并提供复跑命令。
          const run = await runCheck(args, !!values.json)
          executions.push(run)
          if (values.json && units) {
            try {
              report.unitResults = readUnitSummary(summary)
            } catch {
              // 不让中断留下的半份 JSON 掩盖子进程退出码，也不把异常正文写入报告。
              report.notes.push('单测报告不完整，无法确认实际用例与跳过项')
            }
          }
          if (run.exitCode !== 0) {
            report.status = 'failed'
            report.failedStep = report.completed
            const failed = units && report.unitResults?.failedFiles
            report.rerun =
              failed && failed.length
                ? ['pnpm', 'test', ...failed]
                : step.includes('<scripts-project>')
                  ? ['pnpm', 'verify', '--scripts', '--json']
                  : step.includes('<changes>')
                    ? retry
                    : ['pnpm', ...step]
            break
          }
          report.completed++
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    if (!values.json && report.rerun) {
      const command = report.rerun
        .map((arg) => (/^[\w./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"))
        .join(' ')
      console.error('验证失败，可复跑 ' + command)
    }
    if (values.json) {
      if (report.status === 'passed' && report.unitResults?.skippedFiles.length) {
        report.rerun = ['pnpm', 'test', ...report.unitResults.skippedFiles]
      }
      console.log(JSON.stringify(report))
    }
    return report.status === 'failed' ? 1 : 0
  }),
  onError: (error: unknown) => {
    console.error(errorMessage(error))
    if (process.argv.slice(2).includes('--json')) {
      console.log(
        JSON.stringify({
          status: 'failed',
          phase,
          completed: 0,
          executions: [],
          unitResults: null,
        }),
      )
    }
    return 1
  },
}

if (import.meta.main) {
  await runScript(cli.program, cli.onError)
}
