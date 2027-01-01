import { existsSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
  isBindingOutput,
  readDomainIndex,
  registryOutputPaths,
  templateOutputPaths,
} from '@verluma/registry-plugin'

import { errorMessage, runScript, tryAsync } from '../effect-script.ts'
import { changesSince, explicitChanges, type Change } from './changes.ts'
import { compareDebt, describeDebt } from './debt.ts'
import { verifySteps } from './execution.ts'
import { loadTask } from './resume.ts'
import { selectTests } from './selection.ts'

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

export function plan(
  changes: Change[],
  index: DomainIndex,
  {
    local = true,
    quick = false,
    base,
    inspectDiff = true,
  }: { local?: boolean; quick?: boolean; base?: string; inspectDiff?: boolean } = {},
) {
  const inputs = local ? testInputs(changes) : changes
  const paths = inputs.map((c) => c.path)
  const touches = (pattern: RegExp) => changes.some(({ path }) => pattern.test(path))
  const steps: string[][] = []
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
  const has = (pattern: RegExp) => paths.some((path) => pattern.test(path))
  const template = existsSync('scripts/template/modules.mjs')
  const manifest = /^apps\/api\/src\/features\/[^/]+\/module\.ts$/
  const assembly =
    template &&
    (paths.some((path) => /(?:\/|\.)module\.ts$/.test(path) && !manifest.test(path)) ||
      has(
        /^(?:scripts\/(?:(?:template|tests)\/|dev\/template-project\.ts)|libs\/registry-plugin\/|apps\/api\/src\/(?:composition\/|shared\/module-manifest\.ts)|apps\/admin\/src\/app\/modules\/)/,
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
  if (has(/^scripts\/(?:context|mcp|codegen|dev|verify|upgrade)\//)) {
    steps.push(['agent:check'])
  } else {
    if (
      has(/^apps\/api\/src\/features\/.+\/(?:router|(?:ai\.)?service|queries|notifications)\.ts$/)
    ) {
      steps.push(['exec', 'node', 'scripts/verify/agent-check.ts', '--operations-only'])
    }
    if (docs) {
      steps.push(['exec', 'node', 'scripts/verify/agent-check.ts', '--guides-only'])
    }
  }
  const contracts = touches(/^libs\/contract\/|^libs\/authz\//)
  const global = has(
    /^(?:package\.json|pnpm-|vite\.config|vitest\.config|tsconfig|\.ox|knip\.json)|\/package\.json$/,
  )
  const selection = selectTests(inputs, index, {
    local,
    quick: quick && !base && !assembly && !global,
    base,
    inspectDiff,
    assembly,
    global,
    contractPaths: changes
      .map((c) => c.path)
      .filter((path) => /^libs\/(?:contract|authz)\//.test(path) || path.endsWith('/router.ts')),
    template,
    supplemental: supplementalUiTests,
    needsTest:
      /^(?:apps\/(?:api|admin)|libs)\/.*\.[cm]?[jt]sx?$|^scripts\/(?:ai\/|oxlint-verluma-plugin)/,
  })
  if (selection.deferred.length) {
    notes.push('快速模式暂缓部分界面验证，去掉 --quick 补齐。直接修改的测试和强制项仍运行')
  }
  if (quick && (base || assembly || global)) {
    notes.push('指定基线、装配或全局配置按常规范围验证')
  }
  if (paths.every(isDocumentation)) {
    return { ...selection, steps, notes }
  }
  // module:printing
  if (
    has(/^(?:libs\/typst\/|apps\/api\/src\/(?:features\/printing\/|http\/plugins\/printing\.))/)
  ) {
    steps.push(['build:printing'])
  }
  // endmodule
  // module:excelize
  // 再跑协议与 API 时必须命中本次变更的引擎。
  if (has(/^libs\/excelize\/(?:go\/|scripts\/build\.mjs$)/)) {
    steps.push(['--filter', '@verluma/excelize', 'test'])
  }
  // endmodule
  // module:csv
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
  const admin = touches(/^apps\/admin\//)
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
  steps.push(...selection.steps)
  if (assembly) {
    steps.push(['template:check', '--tagsFilter', '!preset'])
    notes.push(
      '装配矩阵由模板 PR 工作流执行，本地可按需运行 node scripts/template/verify-matrix.ts',
    )
  } else if (template) {
    const tests: string[] = []
    if (
      has(
        /^scripts\/verify\/(?:changes|execution|selection|scenarios|verify(?:-report)?|playwright(?:-reporter)?|resume)\.[cm]?[jt]s$/,
      )
    ) {
      tests.push(
        ...['selection', 'changes', 'scenarios', 'execution'].map(
          (name) => 'scripts/tests/verify-' + name + '.test.mjs',
        ),
      )
    }
    if (
      has(
        /^scripts\/(?:context\/context|verify\/agent-check|dev\/(?:test-env|toolchain)|verify\/(?:verify(?:-report)?|compare-tests|test-impact))\.ts$/,
      )
    ) {
      tests.push('scripts/tests/agent-workflow.test.mjs')
    }
    if (has(/^scripts\/verify\/agent-check\.ts$/)) {
      tests.push('scripts/tests/agent-check.test.mjs')
    }
    if (
      has(
        /^scripts\/(?:context\/(?:context|operation-context|application-manifest|state-transitions)\.ts|mcp\/ts-lsp-mcp\.mjs)$/,
      )
    ) {
      tests.push('scripts/tests/operation-context.test.mjs')
    }
    if (
      has(
        /^(?:scripts\/context\/(?:context|state-transitions)\.ts|libs\/contract\/src\/enums\.ts|apps\/api\/src\/features\/(?:notices|resources|exports|imports)\/(?:logic|repo)\.ts)$/,
      )
    ) {
      tests.push('scripts/tests/state-transitions.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:compare-tests|test-impact|verify)\.ts$/)) {
      tests.push('scripts/tests/direct-tests.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:debt|verify)\.ts$/)) {
      tests.push('scripts/tests/debt.test.mjs')
    }
    if (has(/^scripts\/upgrade\/(?:upgrade(?:-catalog|-patch)?|verluma)\.ts$/)) {
      tests.push('scripts/tests/upgrade.test.mjs')
    }
    if (has(/^scripts\/(?:codegen\/rename|upgrade\/(?:tables|verluma))\.ts$/)) {
      tests.push('scripts/tests/verluma.test.mjs')
    }
    if (has(/^scripts\/verify\/(?:(?:test-impact|verify)\.ts|ci\.mjs)$/)) {
      tests.push('scripts/tests/test-scopes.test.mjs')
    }
    if (has(/^scripts\/dev\/(?:doctor\.ts|splinter\.sql)$/)) {
      tests.push('scripts/tests/splinter.test.mjs')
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
  return { ...selection, steps, notes }
}

// 从合并前保留的来源记录解释实际目标，不再对每个文件重新运行规划器。
async function explain(
  changes: Change[],
  scripts: boolean,
  combined: ReturnType<typeof plan>,
  retry: string[],
  quick: boolean,
) {
  const delivery = existsSync('scripts/template/delivery.ts')
    ? await import(new URL('../template/delivery.ts', import.meta.url).href)
    : null
  const inputs = new Set(testInputs(changes))
  const checkNames = combined.steps
    .filter(
      (args) =>
        args[0] !== 'test' &&
        args[0] !== 'test:scope' &&
        !args.includes('<scripts-project>') &&
        !args[2]?.startsWith('test:'),
    )
    .map((args) =>
      args[0] === '--filter'
        ? args[2]
        : args[0] === 'exec'
          ? args[1] === 'node'
            ? args[2]
            : args[3]
          : args[0],
    )
  return changes.map((change) => {
    const { path } = change
    const row = combined.rows.find((item) => item.path === path)
    const targets = combined.targets.filter((item) => item.path === path && !item.deferred)
    const e2e = targets
      .filter((item) => item.layer === 'e2e')
      .map((item) => item.file.slice('apps/admin/'.length))
    const fallback = combined.fallbackPaths.includes(path)
    const unitScope =
      fallback || combined.scope?.widePaths.includes(path)
        ? 'all'
        : row?.scoped
          ? combined.scope
            ? 'scoped'
            : 'all'
          : targets.some((t) => t.layer === 'unit')
            ? 'targeted'
            : 'none'
    return {
      ...row,
      path,
      domains: row?.domains ?? [],
      fallback,
      unitScope,
      ...(!inputs.has(change) ? { generatedWithSource: true } : {}),
      delivery: delivery?.explainTemplateFile(path) ?? null,
      e2e,
      checks: [
        ...(scripts ? ['scripts'] : []),
        ...checkNames,
        ...(unitScope === 'none' ? [] : [combined.scope ? 'test:scope' : 'test']),
        ...(targets.some((t) => t.layer === 'browser') ? ['test:browser'] : []),
        ...(e2e.length ? ['test:e2e'] : []),
      ],
      rerun:
        !inputs.has(change) || change.status === 'D'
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

function shellCommand(args: string[]) {
  return args
    .map((arg) => (/^[\w./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"))
    .join(' ')
}

let phase = 'arguments'
const cli = {
  program: tryAsync(async () => {
    const started = performance.now()
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        changed: { type: 'boolean' },
        quick: { type: 'boolean' },
        collect: { type: 'boolean' },
        resume: { type: 'string' },
        'allow-wide': { type: 'boolean' },
        base: { type: 'string' },
        plan: { type: 'boolean' },
        explain: { type: 'boolean' },
        'compare-tests': { type: 'boolean' },
        scripts: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    })
    if (
      (values.changed && (positionals.length || values.resume)) ||
      (values.resume && values.quick) ||
      (!values.changed && !positionals.length && !values.scripts && !values.resume) ||
      (!values.changed && values.base)
    ) {
      throw new Error(
        '用法：pnpm verify --changed [--base <ref>] 或 pnpm verify [--resume <任务标识>] <文件...> [--plan | --explain | --collect | --compare-tests] [--allow-wide] [--quick] [--scripts] [--json]',
      )
    }
    phase = values.changed ? 'git' : 'paths'
    const previous = values.resume ? loadTask(values.resume) : undefined
    const base = previous?.base ?? values.base
    const scripts = !!(previous?.scripts || values.scripts)
    const original = previous?.paths ?? []
    const baseline = previous?.base
      ? changesSince(previous.base).filter((c) => original.includes(c.path))
      : []
    const changes = values.changed
      ? changesSince(values.base ?? 'HEAD')
      : [
          ...baseline,
          ...explicitChanges([
            ...original.filter((path) => !baseline.some((c) => c.path === path)),
            ...positionals,
          ]).filter((c) => !baseline.some((b) => b.path === c.path)),
        ]
    phase = 'planning'
    const index = changes.every(({ path }) => isDocumentation(path))
      ? []
      : await readDomainIndex(process.cwd())
    const quick = !!values.quick
    const result = plan(changes, index, { quick, base })
    if (scripts) {
      result.steps.unshift(['exec', 'tsc', '--noEmit', '-p', '<scripts-project>'])
    }
    const planned = !!(values.plan || values.explain || values.collect || values['compare-tests'])
    const comparison = values['compare-tests']
      ? await (
          await import('./compare-tests.ts')
        ).compareTests(changes, result.steps, testInputs(changes))
      : undefined
    const retry = ['pnpm', 'verify', ...process.argv.slice(2)]
    const explanations = values.explain
      ? await explain(changes, scripts, result, retry, quick)
      : undefined
    const debt = compareDebt(changes, base)
    const planningMs = Math.round(performance.now() - started)
    if (!values.json) {
      for (const line of describeDebt(debt)) {
        console.log(line)
      }
      if (comparison !== undefined) {
        console.log(comparison ? JSON.stringify(comparison, null, 2) : '计划不含根单测，无可对照项')
      }
      if (explanations) {
        console.log(JSON.stringify(explanations, null, 2))
      }
      if (result.scope) {
        console.log(
          '模板单测范围 ' +
            (result.scope.all ? '全部' : result.scope.modules.join('、') || '仅显式补选'),
        )
      }
      if (result.e2e.length) {
        console.log(
          '页面 ' +
            result.e2e.map((t) => [t.file, ...t.tags, ...t.lines].join(' ')).join('、') +
            '。业务条数待收集，登录单独计数',
        )
      }
      if (!previous) {
        console.log(
          result.steps.map((step) => shellCommand(['pnpm', ...step])).join('\n') ||
            '没有需要验证的改动',
        )
      }
    }
    phase = planned ? 'planning' : 'execution'
    const execution = await verifySteps(result, changes, testInputs(changes), {
      planned,
      collect: !!values.collect,
      allowWide: !!values['allow-wide'] || process.env.CI === 'true' || process.env.CI === '1',
      json: !!values.json,
      previous,
      scripts,
      base,
    })
    const report = {
      changes,
      ...result,
      ...execution,
      explanations,
      comparison,
      debt,
      planningMs,
      durationMs: Math.round(performance.now() - started),
    }
    if (!planned && report.status !== 'passed' && !report.rerun && !report.wide.length) {
      report.rerun = retry
    }
    if (!planned && report.deferred.length && !report.rerun && !report.wide.length) {
      report.rerun = retry.filter((arg) => arg !== '--quick')
    }
    if (values.json) {
      console.log(JSON.stringify(report))
    } else {
      if (previous) {
        console.log(
          report.steps.map((step) => shellCommand(['pnpm', ...step])).join('\n') || '没有待补步骤',
        )
      }
      for (const { layer, paths, reason } of report.wide) {
        console.log('范围扩大 ' + layer + ' ' + reason + ' ' + paths.join('、'))
      }
      if (report.collection) {
        console.log(
          '收集 ' +
            report.collection.durationMs +
            ' ms，业务 ' +
            report.collection.business +
            ' 条，登录准备 ' +
            report.collection.setup +
            ' 条',
        )
      }
      if (planned && report.e2e.length) {
        const { businessMs, basis } = report.estimate
        console.log('耗时预估 ' + (businessMs === null ? '' : businessMs + ' ms，') + basis)
      }
      if (report.unavailableTests.length) {
        console.log('缺少关联测试 ' + report.unavailableTests.join('、'))
      }
      if (report.notApplicable.length) {
        console.log('裁剪后不适用 ' + report.notApplicable.join('、'))
      }
      if (report.reused.length) {
        console.log('沿用同任务结果 ' + report.reused.length + ' 项')
      }
      for (const [layer, summary] of [
        ['单测', report.unitResults],
        ['组件', report.browserResults],
        ['页面', report.e2eResults],
      ] as const) {
        if (summary) {
          console.log(
            layer +
              '通过 ' +
              summary.passed +
              '，失败 ' +
              summary.failed +
              '，跳过 ' +
              summary.skipped,
          )
        }
      }
      if (report.e2eResults) {
        console.log(
          '登录通过 ' +
            report.e2eResults.setupPassed +
            '，业务中断 ' +
            report.e2eResults.interrupted +
            '，未运行 ' +
            report.e2eResults.notRun,
        )
      }
      for (const note of report.notes) {
        console.log(note)
      }
      console.log(
        '规划 ' + report.planningMs + ' ms，总计 ' + report.durationMs + ' ms，' + report.status,
      )
      if (report.task) {
        console.log('任务 ' + report.task)
      }
      if (report.rerun) {
        console.error('仍有未验证项，可复跑 ' + shellCommand(report.rerun))
      }
    }
    return planned || report.status === 'passed' ? 0 : 1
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
