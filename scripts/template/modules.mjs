import { existsSync } from 'node:fs'
import { join, matchesGlob } from 'node:path'

import {
  isBindingOutput,
  moduleNamespaceConventions,
  registryOutputPaths,
  templateOutputPaths,
} from '@verluma/registry-plugin'

import { impactedTests } from '../verify/test-impact.ts'
import {
  bindingSources,
  externalQueryFiles,
  moduleDeliverables,
  moduleDependencies,
  sharedSkillFiles,
} from './modules.gen.mjs'

// 跨域集成套件直接构造这些模块的路由、SQL 表或权限夹具。
// 它不是「模块拥有哪些文件」的真理源，只登记必须随模块一起整文件移除的用例。
const testRequirements = {
  'apps/admin/e2e/enterprise-identity.spec.ts': ['departments'],
  'apps/api/dev/csv-check.ts': ['csv'],
  'apps/api/src/infra/context-engine/csv.component.test.ts': ['context-engine', 'csv'],
  'apps/api/src/infra/context-engine/xlsx.component.test.ts': ['context-engine', 'excelize'],
  'apps/api/src/infra/spreadsheet.test.ts': ['exports', 'csv', 'excelize'],
  'apps/api/dev/deployment-check/ops.mjs': ['ops'],
  'apps/api/dev/deployment-check/departments.mjs': ['departments'],
  'apps/api/dev/deployment-check/approvals.mjs': ['approvals'],
  'apps/api/dev/deployment-check/transfers.mjs': ['exports', 'imports'],
  'apps/api/dev/deployment-check/approved-export.mjs': ['approvals', 'exports', 'imports'],
  'apps/api/src/contract-consistency.test.ts': ['ai', 'departments'],
  'apps/api/src/features/approvals/adapters.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ai/eval.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ai/service.test.ts': ['departments', 'exports'],
  'apps/api/src/features/crud-query-cost.test.ts': ['departments'],
  'apps/api/src/features/enterprise-identity/service.test.ts': ['departments'],
  'apps/api/src/features/dashboard/service.test.ts': ['departments', 'exports', 'ops'],
  'apps/api/src/features/departments/user-authz-escalation.test.ts': ['exports'],
  'apps/api/src/features/notices/notices-inbox.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ops-dashboard.test.ts': ['exports', 'ops'],
  'apps/api/src/features/resources/service.test.ts': ['exports'],
  'apps/api/src/features/slices.test.ts': ['exports'],
  'apps/api/src/features/system-closed-loop.test.ts': ['departments', 'exports'],
  'apps/api/src/http/app.test.ts': ['exports'],
  'apps/api/src/http/plugins/ai.plugin.test.ts': ['departments', 'exports'],
  'apps/api/src/http/plugins/external.plugin.scope.test.ts': ['departments'],
  'apps/api/src/shared/principal-loader.test.ts': ['departments'],
  // 纯核心的数据范围单测只断言「主体带 DEPT_* 范围时如何投影 SQL」，不依赖部门模块安装：
  // `resolveDataScope()` 不再读全局安装开关，因此这两份文件在所有矩阵场景里都保留。
  'apps/api/src/testing/ai-quota-scripts.ts': ['ai'],
  'apps/api/src/testing/ai-department-fixture.ts': ['ai', 'departments', 'exports'],
  'apps/api/src/testing/http-routers.ts': ['exports'],
  'apps/api/src/testing/user-membership.ts': ['departments'],
  'libs/authz/src/ai-actions.test.ts': ['ai'],
  'libs/contract/src/contracts.test.ts': [
    'external',
    'ai',
    'approvals',
    'context-engine',
    'departments',
    'enterprise-identity',
    'exports',
    'printing',
    'ops',
  ],
  'libs/db/src/transfer-jobs.test.ts': ['imports', 'exports'],
}

// R1 双向断言的另一半：登记的路径必须真实存在，避免矩阵悄悄漏删一个已改名文件。
const missingFixtures = Object.keys(testRequirements).filter(
  (file) => !existsSync(join(import.meta.dirname, '../..', file)),
)
if (missingFixtures.length > 0) {
  throw new Error(`testRequirements 登记了不存在的文件：\n${missingFixtures.join('\n')}`)
}

export const tableModules = ['csv', 'excelize']

export function excludedModules(value, preset, tables) {
  const modules = new Set(preset === 'without-import-export' ? ['exports', 'imports'] : [])
  if (value !== undefined) {
    for (const id of value.split(',').map((part) => part.trim())) {
      if (!Object.hasOwn(moduleDeliverables, id)) {
        throw new Error(`未知的可选模块：${id}`)
      }
      modules.add(id)
    }
  }
  if (modules.has('imports') !== modules.has('exports')) {
    throw new Error('导入导出中心共用页面，请同时排除 exports,imports')
  }
  const explicit = new Set(tables?.split(',').map((part) => part.trim()))
  for (const id of explicit) {
    if (!tableModules.includes(id)) {
      throw new Error(`未知的表格组件：${id}，请使用 csv 或 excelize`)
    }
    if (modules.has(id)) {
      throw new Error(`不能同时选择和排除表格组件：${id}`)
    }
  }
  if (!modules.has('exports') && !explicit.size) {
    throw new Error(
      '导入导出中心需要显式选择表格组件，请传 --tables csv、--tables excelize 或 --tables csv,excelize；无需中心时传 --without exports,imports',
    )
  }
  for (const id of tableModules) {
    if (!explicit.has(id)) {
      modules.add(id)
    }
  }
  return modules
}

export function selectedModules(excluded) {
  return new Set(Object.keys(moduleDeliverables).filter((id) => !excluded.has(id)))
}

const regeneratedFiles = new Map([
  [templateOutputPaths.guards, 'registry'],
  ...registryOutputPaths.map((path) => [path, 'registry']),
  ['apps/admin/src/routeTree.gen.ts', 'routes'],
  ['libs/authz/cedar.schema.json', 'cedar'],
])

export function generatedFileKind(file) {
  if (file.startsWith('libs/db/migrations/')) {
    return 'migration'
  }
  if (file === 'pnpm-lock.yaml') {
    return 'dependencies'
  }
  return isBindingOutput(file) ? 'registry' : regeneratedFiles.get(file)
}

const modules = Object.entries(moduleDeliverables)
const compareIds = (left, right) => (left < right ? -1 : left > right ? 1 : 0)
const optionalModules = Object.keys(moduleDeliverables).sort(compareIds)

export function optionalOwners(file) {
  return modules
    .filter(
      ([id, { files: patterns }]) =>
        !(id === 'ai' && sharedSkillFiles.includes(file)) &&
        patterns.some((pattern) => matchesGlob(file, pattern)),
    )
    .map(([id]) => id)
}

export function fixtureModules(file) {
  return Object.hasOwn(testRequirements, file) ? testRequirements[file] : []
}

/** 文件可能横跨多个模块，整文件集成测试还须满足显式登记的模块依赖。 */
export function requiredModules(file) {
  return [...new Set([...optionalOwners(file), ...fixtureModules(file)])]
}

// 常驻模块与可选模块共用命名空间约定。HTTP 插件另有 module.ts 和独立入口。
const permanentNamespaces = Object.keys(moduleDependencies)
  .filter((id) => !Object.hasOwn(moduleDeliverables, id))
  .map((id) => [
    id,
    [
      ...moduleNamespaceConventions,
      'apps/api/src/http/{id}.ts',
      'apps/api/src/http/{id}.*.ts',
      'apps/api/src/http/{id}-*/**',
      'apps/admin/src/{id}-*/**',
      'apps/api/src/http/plugins/{id}.*',
    ].map((pattern) => pattern.replace('{id}', id)),
  ])

function businessOwners(file) {
  const permanent = permanentNamespaces
    .filter(([, patterns]) => patterns.some((pattern) => matchesGlob(file, pattern)))
    .map(([id]) => id)
  // 任一入口即可交付共享实现，但修改它时须分别验证所有消费者。
  return [...new Set([...optionalOwners(file), ...permanent, ...anyOfModules(file)])]
}

/** 业务测试优先归属被测模块；独立的跨模块夹具才以它登记的依赖为归属。 */
export function testModulesForPath(file) {
  const owners = businessOwners(file)
  if (owners.length) {
    return owners
  }
  const fixtures = fixtureModules(file)
  if (fixtures.length) {
    const source = file.replace(/(?:\.property|\.browser)?\.test(\.[^.]+)$/, '$1')
    if (source !== file && existsSync(join(import.meta.dirname, '../..', source))) {
      return businessOwners(source)
    }
  }
  return fixtures
}

// 绑定实现继承声明清单的共享交付条件。
const bindingOwners = new Map(bindingSources)

export function anyOfModules(path) {
  const file = bindingOwners.get(path) ?? path
  if (
    matchesGlob(file, 'apps/api/src/shared/{context-provider,context-needs,context-needs.test}.ts')
  ) {
    return ['ai', 'context-engine']
  }
  if (file === 'scripts/dev/prepare-transfers.mjs') {
    return tableModules
  }
  if (file === 'libs/db/src/migrated-test-db.ts') {
    return ['external', 'exports']
  }
  if (file === 'apps/api/src/shared/spreadsheet-formats.ts') {
    return ['exports', 'imports']
  }
  if (file === 'apps/api/src/shared/approval-withdrawn.ts') {
    return ['approvals', 'exports']
  }
  if (sharedSkillFiles.includes(file)) {
    return ['ai', 'external']
  }
  if (matchesGlob(file, 'apps/api/src/features/**/agent.ts')) {
    return externalQueryFiles.includes(file) ? ['ai', 'external'] : ['ai']
  }
  if (
    [
      'apps/api/src/features/proposals/**',
      'apps/api/src/features/notices/proposal.ts',
      'apps/api/src/features/users/queries.ts',
      'apps/api/src/shared/agent-query.ts',
      'apps/api/src/shared/proposal-digest.ts',
      'apps/admin/src/features/proposals/**',
      'libs/contract/src/domains/proposals/**',
      'libs/db/src/schema/proposals*.ts',
    ].some((pattern) => matchesGlob(file, pattern))
  ) {
    return ['ai', 'external']
  }
  if (
    ['apps/api/src/shared/controlled-export.ts', 'apps/api/src/shared/json-digest.ts'].includes(
      file,
    )
  ) {
    return ['ai', 'external', 'exports']
  }
  return []
}

/** 先装配核心，再追加选中模块的文件。输入只来自交付源文件白名单。 */
export function selectTemplateFiles(sourceFiles, selected) {
  const files = []
  const filesByModule = new Map(modules.map(([id]) => [id, []]))
  for (const file of new Set(sourceFiles)) {
    if (
      regeneratedFiles.has(file) ||
      isBindingOutput(file) ||
      file.startsWith('libs/db/migrations/')
    ) {
      continue
    }
    const consumers = anyOfModules(file)
    if (consumers.length && !consumers.some((id) => selected.has(id))) {
      continue
    }
    const [owner, ...requires] = requiredModules(file)
    if (owner === undefined) {
      files.push(file)
    } else {
      filesByModule.get(owner).push({ file, requires })
    }
  }
  for (const id of selected) {
    for (const { file, requires } of filesByModule.get(id)) {
      if (requires.every((required) => selected.has(required))) {
        files.push(file)
      }
    }
  }
  return files
}

/** 未安装模块的 `guardExempt` 不会进入初始迁移的触发器豁免列表。 */
export function guardExemptTables(selected) {
  return [...selected].flatMap((id) => moduleDeliverables[id].guardExempt)
}

function scenario(selected) {
  return {
    selected: optionalModules.filter((id) => selected.has(id)),
    without: optionalModules.filter((id) => !selected.has(id)),
  }
}

const fullMatrix = [
  scenario(new Set()),
  scenario(new Set(['context-engine'])),
  ...tableModules.flatMap((id) => [
    scenario(new Set(['context-engine', id])),
    scenario(new Set(['exports', 'imports', id])),
  ]),
  scenario(selectedModules(new Set(['ai', 'external']))),
  ...optionalModules
    .filter((id) => id !== 'imports')
    .map((id) =>
      scenario(selectedModules(new Set(id === 'exports' ? ['exports', 'imports'] : [id]))),
    ),
]

export function moduleScenario(required) {
  const closure = new Set(required)
  // Set 遍历会继续访问新增项；核心插件也可能传递依赖某个可选模块。
  for (const id of closure) {
    if (id === 'exports') {
      closure.add('imports')
    }
    if (id === 'imports') {
      closure.add('exports')
    }
    for (const dep of moduleDependencies[id] ?? []) {
      closure.add(dep)
    }
  }
  return scenario(closure)
}

const generatedPaths = new Set([...regeneratedFiles.keys(), ...Object.values(templateOutputPaths)])

/** 装配基础设施变化要覆盖完整矩阵，普通核心代码只验证最小核。 */
function isAssemblySource(file) {
  return (
    file.startsWith('scripts/template/') ||
    file.startsWith('scripts/tests/') ||
    file.startsWith('libs/registry-plugin/') ||
    file.startsWith('apps/api/src/composition/') ||
    file === 'apps/api/src/shared/module-manifest.ts' ||
    file.startsWith('apps/admin/src/app/modules/') ||
    file === 'apps/admin/scripts/generate-routes.ts' ||
    file === '.github/workflows/template.yml'
  )
}

/** 未知、共享或不完整的差异不能缩小装配验证。测试归属与装配风险分别计算。 */
export function planTemplateMatrix(changes) {
  if (!changes?.length) {
    return { mode: 'full', scenarios: fullMatrix, testScopes: null }
  }
  const scenarios = new Map()
  const touched = new Set()
  let core = false
  let allScenarios = false
  let moduleEvidence = false
  let generated = false
  for (const change of changes) {
    const { path, status } = typeof change === 'string' ? { path: change, status: 'M' } : change
    if (
      // 浏览器用例、翻译、开发指引不改变模块装配，交给各自的验证入口。
      /^apps\/admin\/(?:e2e\/|messages\/[^/]+\.json$|(?:playwright|vitest\.browser)\.config\.ts$|src\/.*\.browser\.test\.tsx?$)/.test(
        path,
      ) ||
      /^(?:\.agents\/skills\/|(?:apps\/admin\/)?AGENTS\.md$|llms\.txt$|apps\/admin\/component-manifest\.json$|\.gitleaksignore$|\.gitleaks\.toml$)/.test(
        path,
      ) ||
      /^(?:libs\/dev-console\/|scripts\/(?:mcp\/|(?:verify\/agent-check|dev\/dev-console[^/]*)\.ts$)|\.github\/workflows\/dev-console\.yml$)/.test(
        path,
      ) ||
      path.startsWith('docs/audits/') ||
      /^(?:README(?:\.[\w-]+)?\.md|(?:docs|apps\/docs)\/.+\.mdx?)$/.test(path)
    ) {
      continue
    }
    if (
      generatedPaths.has(path) ||
      isBindingOutput(path) ||
      (status === 'A' &&
        /^libs\/db\/migrations\/[^/]+\/(migration\.sql|snapshot\.json)$/.test(path))
    ) {
      generated = true
      continue
    }
    if (anyOfModules(path).length) {
      allScenarios = true
    }
    const owners = testModulesForPath(path)
    const manifest = /(?:\/module|\.module)\.ts$/.test(path)
    if (manifest && status !== 'A') {
      allScenarios = true
    }
    if (owners.length) {
      moduleEvidence = true
      for (const id of owners) {
        touched.add(id)
      }
    } else if (isAssemblySource(path)) {
      core = true
      allScenarios = true
    } else if (/^(?:apps|libs)\/[^/]+\/(?:src|dev)\//.test(path) && !manifest) {
      core = true
    } else {
      return { mode: 'full', scenarios: fullMatrix, testScopes: null }
    }
    const combination = moduleScenario([...owners, ...requiredModules(path)])
    // 测试中心时显式选择两项，不将两种引擎误报为业务硬依赖。
    const { selected } = combination
    const test =
      selected.includes('exports') && !tableModules.some((id) => selected.includes(id))
        ? moduleScenario([...selected, ...tableModules])
        : combination
    scenarios.set(test.selected.join(','), test)
  }
  if (generated && !moduleEvidence) {
    allScenarios = true
  }
  if (generated && !core && !touched.size) {
    return { mode: 'full', scenarios: fullMatrix, testScopes: null }
  }
  const extra = impactedTests(changes.map((c) => (typeof c === 'string' ? c : c.path)))
  return {
    mode: allScenarios ? 'full' : 'affected',
    scenarios: allScenarios ? fullMatrix : [...scenarios.values()],
    testScopes: {
      core,
      modules: [...touched].sort(compareIds),
      ...(extra.length ? { extra } : {}),
    },
  }
}
