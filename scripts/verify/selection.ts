import { existsSync, globSync, readFileSync } from 'node:fs'
import { matchesGlob } from 'node:path'

import type { readDomainIndex } from '@verluma/registry-plugin'

import type { Change } from './changes.ts'
import { changedCases, uiScenarios } from './scenarios.ts'
import { impactedTests } from './test-impact.ts'

type DomainIndex = Awaited<ReturnType<typeof readDomainIndex>>
type Layer = 'unit' | 'browser' | 'e2e'
export type Scenario = { file: string; tags: string[]; lines: number[] }
export type Target = Scenario & {
  layer: Layer
  path: string
  reason: string
  expanded: boolean
  deferred: boolean
}

const scopeUrl = new URL('../template/test-scopes.mjs', import.meta.url)
const scopes: {
  describeScope: (changes: Change[]) => { all: boolean; modules: string[]; widePaths: string[] }
} | null = existsSync(scopeUrl) ? await import(scopeUrl.href) : null

const admin = 'apps/admin/'
const browserConfig = 'apps/admin/vitest.browser.config.ts'
const sharedUi = /^apps\/admin\/src\/(?:app|components|lib|hooks|config)\//
const shared =
  /^(?:libs\/(?:authz|db|contract\/src\/(?:core|extensions))\/|apps\/api\/src\/(?:shared|infra|http|composition)\/)/
const standaloneTests = {
  'libs/registry-plugin/': 'src/**/*.test.ts',
  'libs/runtime/': 'src/**/*.test.ts',
  'libs/db-comments/': 'src/**/*.test.ts',
  'apps/admin/src/mcp-apps/public-dict/': '*.browser.test.{ts,tsx}',
}

function layerOf(file: string): Layer | undefined {
  if (file.includes('.browser.test.')) {
    return 'browser'
  }
  if (file.endsWith('.spec.ts')) {
    return 'e2e'
  }
  if (/\.test\.[cm]?[jt]sx?$/.test(file) && !/^scripts\/(?:tests|template)\//.test(file)) {
    return 'unit'
  }
  return undefined
}

function sameName(path: string) {
  if (!/^(?:apps\/(?:api|admin)\/src|libs\/[^/]+\/src)\/.*\.tsx?$/.test(path)) {
    return []
  }
  const stem = path.replace(/\.tsx?$/, '')
  return [
    '.test.ts',
    '.property.test.ts',
    ...(path.startsWith(admin) ? ['.test.tsx', '.browser.test.ts', '.browser.test.tsx'] : []),
  ]
    .map((suffix) => stem + suffix)
    .filter(existsSync)
}

function owns(entry: DomainIndex[number], path: string, local: boolean) {
  if (
    path.startsWith(entry.backend + '/') ||
    (entry.contract && path.startsWith(entry.contract + '/'))
  ) {
    return true
  }
  if (
    entry.id === 'ai' &&
    (/^apps\/api\/src\/features\/.+\/ai(?:\.(?:repo|service|logic))?\.ts$/.test(path) ||
      path === 'apps/admin/src/stores/ai-assistant-store.ts')
  ) {
    return true
  }
  // PR 保留旧目录匹配作为下限，新规则只做补选。
  return local
    ? path.startsWith(admin) && entry.selectionGlobs.some((pattern) => matchesGlob(path, pattern))
    : entry.frontend.some((root) => path.startsWith(root + '/')) || entry.routes.includes(path)
}

function domainSpecs(id: string, specs: string[]) {
  const files = specs.filter((file) =>
    new RegExp('^apps/admin/e2e/' + RegExp.escape(id) + '(?:-|\\.)').test(file),
  )
  const smoke = 'apps/admin/e2e/smoke.spec.ts'
  if (!files.length && specs.includes(smoke)) {
    files.push(smoke)
  }
  if (id.endsWith('s')) {
    files.push(
      ...specs.filter((file) => file.startsWith('apps/admin/e2e/' + id.slice(0, -1) + '-')),
    )
  }
  return files
}

export function mergeScenarios(targets: Scenario[]): Scenario[] {
  return [...Map.groupBy(targets, (t) => t.file)].map(([file, items]) => {
    const full = items.some((t) => !t.tags.length && !t.lines.length)
    return {
      file,
      tags: full ? [] : [...new Set(items.flatMap((t) => t.tags))],
      lines: full ? [] : [...new Set(items.flatMap((t) => t.lines))],
    }
  })
}

export function e2eStep(scenarios: Scenario[]) {
  const prefix = ['--filter', '@verluma/admin', 'test:e2e']
  const first = scenarios[0]!
  if (scenarios.length === 1 && first.tags.length && !first.lines.length) {
    return [
      ...prefix,
      first.file.slice(admin.length),
      '--grep',
      '(?:^|\\s)(?:' + first.tags.map((tag) => RegExp.escape(tag)).join('|') + ')(?=\\s|$)',
    ]
  }
  if (scenarios.some((t) => t.tags.length || t.lines.length)) {
    return [...prefix, '--test-list', '<test-list>']
  }
  return [...prefix, ...scenarios.map((t) => t.file.slice(admin.length))]
}

function absent(id: string) {
  const binding = admin + 'src/app/modules/' + id + '.gen.ts'
  return existsSync(binding) && readFileSync(binding, 'utf8').includes('./' + id + '.absent.ts')
}

// 派生项目没有模板脚本。仅由生成绑定确认缺失模块，不能用测试文件不存在反推裁剪。
export function trimmedConsumer(file: string) {
  const feature = /^apps\/api\/src\/(?:features|infra)\/([^/]+)\//.exec(file)?.[1]
  if (feature && absent(feature === 'imports' ? 'exports' : feature)) {
    return true
  }
  const plugin = /^apps\/api\/src\/http\/plugins\/([\w-]+)\.plugin\./.exec(file)?.[1]
  if (plugin && absent(plugin)) {
    return true
  }
  if (
    /^apps\/api\/src\/(?:features\/(?:ai\/(?:eval|service)|notices\/notices-inbox|system-closed-loop)|http\/plugins\/ai\.plugin)\.test\.ts$/.test(
      file,
    )
  ) {
    return absent('departments') || absent('exports')
  }
  if (file === 'apps/api/src/contract-consistency.authz.test.ts') {
    return absent('ai') || absent('departments')
  }
  if (file === 'apps/api/src/features/approvals/adapters.exports.test.ts') {
    return absent('departments') || absent('exports') || !existsSync('libs/csv/package.json')
  }
  if (
    file === 'apps/api/src/features/approvals/adapters.test.ts' ||
    file === 'apps/api/src/features/crud-query-cost.test.ts'
  ) {
    return absent('departments')
  }
  return (
    /^apps\/api\/src\/(?:features\/(?:slices|departments\/user-authz-escalation\.exports)|http\/app)\.test\.ts$/.test(
      file,
    ) && absent('exports')
  )
}

export function selectTests(
  inputs: Change[],
  index: DomainIndex,
  options: {
    local: boolean
    quick: boolean
    assembly: boolean
    global: boolean
    contractPaths: string[]
    template: boolean
    base?: string
    inspectDiff?: boolean
    supplemental: (has: (pattern: RegExp) => boolean) => string[]
    needsTest: RegExp
  },
) {
  const { local, quick, assembly, global, contractPaths, template, supplemental } = options
  const targets: Target[] = []
  const fallbackPaths: string[] = []
  const missing = new Set<string>()
  const notApplicable = new Set<string>()
  const domains = new Set<string>()
  const specs = inputs.some((c) => c.path.startsWith(admin))
    ? globSync('apps/admin/e2e/*.spec.ts')
        .filter((file) => !file.endsWith('.setup.spec.ts'))
        .sort()
    : []
  const extras = new Set<string>()
  const rows = inputs.map(({ path, status }) => {
    const ui = path.startsWith(admin)
    const direct = layerOf(path)
    const ordinary =
      ui &&
      path.startsWith(admin + 'src/') &&
      status !== 'D' &&
      !direct &&
      !/\.gen\.|\/(?:auth|permissions|step-evidence)[/.-]|auth-store\./.test(path)
    const owners = index.filter((entry) => owns(entry, path, local))
    owners.forEach((entry) => domains.add(entry.domain))
    const consumers = impactedTests([path])
    const unavailableTests: string[] = []
    const start = targets.length
    const add = (
      file: string,
      reason: string,
      expanded = false,
      tags: string[] = [],
      lines: number[] = [],
      layer = layerOf(file),
    ) => {
      if (!layer) {
        return
      }
      if (file !== '*' && !existsSync(file)) {
        if (local && trimmedConsumer(file)) {
          notApplicable.add(file)
          return
        }
        unavailableTests.push(file)
        missing.add(file)
        return
      }
      targets.push({
        path,
        layer,
        file,
        tags,
        lines,
        reason,
        expanded,
        deferred: local && quick && ordinary && layer !== 'unit',
      })
    }
    const extraTests = consumers.filter(existsSync)
    extraTests.forEach((file) => extras.add(file))
    for (const file of consumers) {
      add(file, '已登记的跨域消费者')
    }
    if (path === 'scripts/verify/arch.ts') {
      add('scripts/verify/arch.test.mjs', '架构规则')
    }
    if (/^apps\/api\/src\/features\/[^/]+\/module\.ts$/.test(path)) {
      for (const file of [
        'apps/api/src/features/slices.test.ts',
        'apps/admin/src/app/modules/module-fallbacks.test.ts',
      ]) {
        if (existsSync(file)) {
          add(file, '模块装配')
        }
      }
    }
    const setup =
      /^apps\/admin\/(?:playwright\.config\.ts$|e2e\/(?:fixtures\/|.*\.setup\.spec\.ts$))/.test(
        path,
      )
    if (setup) {
      for (const file of specs) {
        add(file, '共享登录、配置或测试夹具', true)
      }
    } else if (direct && status !== 'D') {
      const lines =
        local && direct === 'e2e' && options.inspectDiff !== false
          ? changedCases(path, options.base)
          : undefined
      add(
        path,
        lines ? '变更的用例声明' : direct === 'e2e' ? '无法隔离声明，验证整份文件' : '直接修改测试',
        direct === 'e2e' && !lines,
        [],
        lines,
      )
    }
    if (/^apps\/admin\/messages\/[^/]+\.json$/.test(path)) {
      if (local) {
        add(admin + 'src/lib/messages.test.ts', '翻译键与插值参数')
      }
      add(admin + 'e2e/locale.spec.ts', '语言切换')
    }
    const special = supplemental((pattern) => pattern.test(path))
    const isolated = local && direct && status !== 'D'
    const mapped = local && !isolated ? uiScenarios(path) : undefined
    const siblings = local && !direct ? sameName(path) : []
    const utility =
      local &&
      status !== 'D' &&
      (!!mapped ||
        (/^apps\/admin\/src\/lib\/(?:plain-markdown|snapshot-diff|password-generator|notice-query)\.ts$/.test(
          path,
        ) &&
          siblings.length > 0) ||
        (/^apps\/admin\/src\/(?:components\/layout\/mobile-header-actions\.tsx|hooks\/use-(?:row-highlight|list-scroll|linked-detail-drawer)\.ts)$/.test(
          path,
        ) &&
          special.length > 0))
    if (
      local &&
      /^(?:apps\/api\/src\/http\/ai-stream-output|libs\/contract\/src\/domains\/ai\/schema)\.ts$/.test(
        path,
      )
    ) {
      add(admin + 'src/features/ai/chat-messages.browser.test.tsx', '流式事件与消息消费')
      add(admin + 'e2e/ai-assistant.spec.ts', '消息流与审批交接', false, ['@stream', '@approval'])
    }
    if (
      local &&
      /^libs\/contract\/src\/domains\/context-engine\/(?:schema|admin)\.ts$/.test(path) &&
      !absent('ai')
    ) {
      add(admin + 'src/features/ai/receipts.browser.test.tsx', '资料确认与回执')
      add(admin + 'e2e/ai-assistant.spec.ts', '读者目录交接', false, ['@reader-catalog'])
      add(admin + 'e2e/ai-dict-run.spec.ts', '资料换版核验', false, ['@step-evidence'])
    }
    if (!isolated) {
      for (const file of siblings) {
        if (!mapped?.browser.includes(file)) {
          add(file, '同名测试')
        }
      }
      for (const file of special) {
        add(file, '跨页面交互')
      }
      for (const [root, pattern] of Object.entries(standaloneTests)) {
        if (path.startsWith(root)) {
          for (const file of globSync(root + pattern).sort()) {
            add(file, '独立包或应用')
          }
        }
      }
      if (mapped) {
        for (const file of mapped.browser) {
          if (
            (file.includes('/features/ai/') && absent('ai')) ||
            (file.includes('/features/context-engine/') && absent('context-engine'))
          ) {
            notApplicable.add(file)
          } else {
            add(file, '组件及交接')
          }
        }
        for (const { file, tags } of mapped.e2e) {
          if (file.includes('/ai-') && absent('ai')) {
            notApplicable.add(file)
            continue
          }
          const enabled = tags.filter(
            (tag) => tag !== '@reader-catalog' || !absent('context-engine'),
          )
          if (enabled.length !== tags.length) {
            notApplicable.add('@reader-catalog')
          }
          if (enabled.length || !tags.length) {
            add(file, '页面交接', !tags.length, enabled)
          }
        }
      }
      for (const entry of owners) {
        if (mapped) {
          continue
        }
        const logic =
          path.endsWith('/logic.ts') &&
          entry.tests.some((file) => /\/logic(?:\.property)?\.test\.ts$/.test(file))
        for (const file of entry.tests) {
          const frontend = file.startsWith(admin)
          if (logic && !/\/logic(?:\.property)?\.test\.ts$/.test(file)) {
            continue
          }
          if (ui && !frontend) {
            continue
          }
          if (
            local &&
            !ui &&
            frontend &&
            !path.startsWith('libs/contract/') &&
            !path.endsWith('/module.ts')
          ) {
            continue
          }
          add(file, logic ? '领域逻辑' : '领域 ' + entry.domain, !logic)
        }
        if (ui) {
          for (const file of domainSpecs(entry.id, specs)) {
            add(
              file,
              file.endsWith('/smoke.spec.ts')
                ? '领域缺少同名流程，保留冒烟'
                : '领域页面 ' + entry.domain,
              true,
            )
          }
        }
      }
      if (path === browserConfig || (sharedUi.test(path) && !utility)) {
        add('*', '共享界面入口或组件配置', true, [], [], 'browser')
      }
    }
    const scoped = !isolated && !utility && (shared.test(path) || sharedUi.test(path))
    const covered = targets
      .slice(start)
      .some(
        (t) =>
          t.file !== '*' &&
          (t.layer !== 'unit' ||
            ui === t.file.startsWith(admin) ||
            extraTests.includes(t.file) ||
            siblings.includes(t.file)),
      )
    if (
      options.needsTest.test(path) &&
      !covered &&
      !scoped &&
      path !== browserConfig &&
      !setup &&
      !mapped
    ) {
      fallbackPaths.push(path)
    }
    return {
      path,
      domains: owners.map((entry) => entry.domain),
      extraTests,
      unavailableTests,
      scoped,
    }
  })
  // 合并生成物不能取消契约门禁，也不能仅靠一致性检查给未知源码标记已覆盖。
  const contractTests = contractPaths.length
    ? globSync([
        'libs/contract/src/contracts*.test.ts',
        'libs/authz/src/authz.test.ts',
        'apps/api/src/contract-consistency*.test.ts',
      ])
        .map((file) => file.replaceAll('\\', '/'))
        .sort()
    : []
  for (const path of contractPaths) {
    for (const file of contractTests) {
      targets.push({
        path,
        layer: 'unit',
        file,
        reason: '契约与授权一致性',
        expanded: false,
        deferred: false,
        tags: [],
        lines: [],
      })
    }
  }
  const active = targets.filter((t) => !t.deferred)
  const files = (layer: Layer) => [
    ...new Set(active.filter((t) => t.layer === layer).map((t) => t.file)),
  ]
  const units = files('unit').sort()
  const browser = files('browser')
  const e2e = mergeScenarios(active.filter((t) => t.layer === 'e2e'))
  if (
    local &&
    e2e.some((t) => t.file === admin + 'e2e/ai-assistant.spec.ts') &&
    absent('context-engine')
  ) {
    notApplicable.add('@reader-catalog')
  }
  const sharedPaths = rows.filter((row) => row.scoped).map((row) => row.path)
  const useScope =
    template && !fallbackPaths.length && (assembly || global || sharedPaths.length > 0)
  const scope = useScope ? scopes?.describeScope(inputs) : null
  const steps: string[][] = []
  const wide = []
  if (fallbackPaths.length || (!template && (global || sharedPaths.length))) {
    steps.push(['test'])
    wide.push({
      layer: 'unit',
      paths: fallbackPaths.length
        ? fallbackPaths
        : global
          ? inputs.map((c) => c.path)
          : sharedPaths,
      reason: '缺少可靠的局部单测范围',
    })
  } else if (useScope) {
    steps.push([
      'test:scope',
      '--name-status0',
      '<changes>',
      ...units.flatMap((file) => ['--include', file]),
    ])
    if (!scope || scope.all) {
      wide.push({
        layer: 'unit',
        paths: scope?.widePaths ?? inputs.map((c) => c.path),
        reason: '模块选测回退全部单测',
      })
    }
  } else if (units.length) {
    steps.push(['test', ...units])
  }
  if (browser.length) {
    const all = browser.includes('*')
    if (all) {
      wide.push({
        layer: 'browser',
        paths: active.filter((t) => t.file === '*').map((t) => t.path),
        reason: '共享界面入口或组件配置',
      })
    }
    steps.push([
      '--filter',
      '@verluma/admin',
      'test:browser',
      ...(all ? [] : browser.map((file) => file.slice(admin.length))),
    ])
  }
  if (e2e.length) {
    steps.push(e2eStep(e2e))
  }
  const deferred = targets.filter(
    (t) =>
      t.deferred &&
      !active.some(
        (other) =>
          other.layer === t.layer &&
          (other.file === '*' ||
            (other.file === t.file &&
              ((!other.tags.length && !other.lines.length) ||
                (t.tags.length && t.tags.every((tag) => other.tags.includes(tag)))))),
      ),
  )
  return {
    steps,
    domains: [...domains],
    fallbackPaths,
    extraTests: [...extras].sort(),
    unavailableTests: [...missing],
    notApplicable: [...notApplicable],
    targets,
    rows,
    wide,
    deferred,
    scope,
    e2e,
    units,
    browser: browser.includes('*') ? ['*'] : browser,
  }
}
