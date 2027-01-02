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
  'apps/api/src/contract-consistency.authz.test.ts': ['ai', 'departments'],
  'apps/api/src/testing/approval-adapters-fixture.ts': ['approvals', 'departments'],
  'apps/api/src/testing/department-authz-fixture.ts': ['departments'],
  'apps/api/src/features/approvals/adapters.test.ts': ['departments'],
  'apps/api/src/features/approvals/adapters.exports.test.ts': ['departments', 'exports', 'csv'],
  'apps/api/src/features/ai/eval.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ai/service.test.ts': ['departments', 'exports'],
  'apps/api/src/features/crud-query-cost.test.ts': ['departments'],
  'apps/api/src/features/enterprise-identity/service.test.ts': ['departments'],
  'apps/api/src/features/dashboard/service.test.ts': ['departments', 'exports', 'ops'],
  'apps/api/src/features/departments/user-authz-escalation.exports.test.ts': ['exports'],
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
  // `resolveDataScope()` 不再读全局安装开关，因此这两份文件在所有组合里都保留。
  'apps/api/src/testing/ai-quota-scripts.ts': ['ai'],
  'apps/api/src/testing/ai-department-fixture.ts': ['ai', 'departments', 'exports'],
  'apps/api/src/testing/http-routers.ts': ['exports'],
  'apps/api/src/testing/user-membership.ts': ['departments'],
  'libs/authz/src/ai-actions.test.ts': ['ai'],
  'libs/contract/src/contracts.ai.test.ts': ['ai'],
  'libs/contract/src/contracts.ops.test.ts': ['ops'],
  'libs/contract/src/contracts.audit.test.ts': [
    'imports',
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

// 登记的路径必须真实存在，改名后同步维护跨模块依赖。
const missingFixtures = Object.keys(testRequirements).filter(
  (file) => !existsSync(join(import.meta.dirname, '../..', file)),
)
if (missingFixtures.length > 0) {
  throw new Error(`testRequirements 登记了不存在的文件：\n${missingFixtures.join('\n')}`)
}

export const tableModules = ['csv', 'excelize']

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

/** 未安装模块的 `guardExempt` 不会进入初始迁移的触发器豁免列表。 */
export function guardExemptTables(selected) {
  return [...selected].flatMap((id) => moduleDeliverables[id].guardExempt)
}

/** 仅解释硬依赖，不隐式决定文件格式。 */
export function moduleClosure(required) {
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
  return optionalModules.filter((id) => closure.has(id))
}

const generatedPaths = new Set([...regeneratedFiles.keys(), ...Object.values(templateOutputPaths)])

/** 注册表及开发工具变动保留核心回归。 */
function isAssemblySource(file) {
  return (
    file.startsWith('scripts/template/') ||
    file.startsWith('scripts/tests/') ||
    file.startsWith('libs/registry-plugin/') ||
    file.startsWith('apps/api/src/composition/') ||
    file === 'apps/api/src/shared/module-manifest.ts' ||
    file.startsWith('apps/admin/src/app/modules/') ||
    file === 'apps/admin/scripts/generate-routes.ts' ||
    file === 'scripts/verify/initialization.mjs'
  )
}

/** 与本地验证共用测试归属。未知或不完整的差异回退全部单测。 */
export function planTestScopes(changes) {
  if (!changes?.length) {
    return null
  }
  const touched = new Set()
  let core = false
  let generated = false
  for (const change of changes) {
    const { path, status } = typeof change === 'string' ? { path: change, status: 'M' } : change
    if (
      // 浏览器用例、翻译、开发指引不影响业务单测，交给各自的验证入口。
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
    const owners = testModulesForPath(path)
    const manifest = /(?:\/module|\.module)\.ts$/.test(path)
    if (owners.length) {
      for (const id of owners) {
        touched.add(id)
      }
    } else if (isAssemblySource(path)) {
      core = true
    } else if (/^(?:apps|libs)\/[^/]+\/(?:src|dev)\//.test(path) && !manifest) {
      core = true
    } else {
      return null
    }
  }
  if (generated && !core && !touched.size) {
    return null
  }
  const extra = impactedTests(changes.map((c) => (typeof c === 'string' ? c : c.path)))
  return {
    core,
    modules: [...touched].sort(compareIds),
    ...(extra.length ? { extra } : {}),
  }
}
