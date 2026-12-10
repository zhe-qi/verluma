import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { moduleDeliverables } from './modules.gen.mjs'

// 跨域集成套件直接构造这些模块的路由、SQL 表或权限夹具。
// 它不是「模块拥有哪些文件」的真理源，只登记必须随模块一起整文件移除的用例。
const testRequirements = {
  'apps/admin/src/components/shells/route-fallback.browser.test.tsx': ['departments', 'exports'],
  'apps/api/src/contract-consistency.test.ts': ['ai', 'departments'],
  'apps/api/src/features/ai/eval.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ai/service.test.ts': ['departments', 'exports'],
  'apps/api/src/features/crud-query-cost.test.ts': ['departments'],
  'apps/api/src/features/dashboard/service.test.ts': ['departments', 'exports', 'ops'],
  'apps/api/src/features/departments/user-authz-escalation.test.ts': ['exports'],
  'apps/api/src/features/notices/notices-inbox.test.ts': ['departments', 'exports'],
  'apps/api/src/features/ops-dashboard.test.ts': ['exports', 'ops'],
  'apps/api/src/features/resources/service.test.ts': ['exports'],
  'apps/api/src/features/slices.test.ts': ['exports'],
  'apps/api/src/features/system-closed-loop.test.ts': ['departments', 'exports'],
  'apps/api/src/http/app.test.ts': ['exports'],
  'apps/api/src/http/plugins/ai.plugin.test.ts': ['departments', 'exports'],
  'apps/api/src/shared/principal-loader.test.ts': ['departments'],
  // 纯核心的数据范围单测只断言「主体带 DEPT_* 范围时如何投影 SQL」，不依赖部门模块安装：
  // `resolveDataScope()` 不再读全局安装开关，因此这两份文件在所有矩阵场景里都保留。
  'apps/api/src/testing/ai-department-fixture.ts': ['ai', 'departments', 'exports'],
  'apps/api/src/testing/user-membership.ts': ['departments'],
  'libs/authz/src/ai-actions.test.ts': ['ai'],
  'libs/contract/src/contracts.test.ts': ['ai', 'departments', 'exports', 'ops'],
  'libs/db/src/db.test.ts': ['departments', 'exports'],
}

// R1 双向断言的另一半：登记的路径必须真实存在，避免矩阵悄悄漏删一个已改名文件。
const missingFixtures = Object.keys(testRequirements).filter(
  (file) => !existsSync(join(import.meta.dirname, '../..', file)),
)
if (missingFixtures.length > 0) {
  throw new Error(`testRequirements 登记了不存在的文件：\n${missingFixtures.join('\n')}`)
}

export function excludedModules(value, preset) {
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
  return modules
}

export function exclusionPatterns(modules) {
  const fixtures = Object.entries(testRequirements)
    .filter(([, required]) => required.some((id) => modules.has(id)))
    .map(([file]) => file)
  return fixtures.concat([...modules].flatMap((id) => moduleDeliverables[id].files))
}

/** 未安装模块的 `guardExempt` 不会进入初始迁移的触发器豁免列表。 */
export function guardExemptTables(excluded) {
  return Object.entries(moduleDeliverables)
    .filter(([id]) => !excluded.has(id))
    .flatMap(([, deliverable]) => deliverable.guardExempt)
}

/** 与 `libs/registry-plugin/src/generate.ts` 的 `renderInitialGuards()` 共用同一占位符。 */
export function renderInitialGuards(template, exemptTables) {
  const clause = exemptTables.length
    ? `      AND table_name NOT IN (${[...new Set(exemptTables)]
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((table) => `'${table}'`)
        .join(', ')})`
    : ''
  return template.replace('{{GUARD_EXEMPT_CLAUSE}}', clause)
}
