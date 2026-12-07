// 除约定目录外，这些入口由对应模块独占。运维控制台不拥有 Webhook 事件表。
const extras = {
  ai: [
    'apps/api/src/http/ai-*.ts',
    'apps/api/src/http/plugins/ai.plugin*.ts',
    'apps/api/src/features/*/ai.ts',
    'apps/api/src/shared/ai-*.ts',
    'apps/api/src/infra/ai*.ts',
    'apps/admin/src/features/ai-audit/**',
    'apps/admin/src/features/ai/**',
    'apps/admin/src/components/ai-elements/**',
    'apps/admin/src/routes/_authenticated/audit/ai.tsx',
    'apps/admin/e2e/ai-*.spec.ts',
    'scripts/ai-eval*',
  ],
  exports: [
    'libs/contract/src/extensions/export-audit.installed.ts',
    'apps/api/src/http/plugins/a2a.*',
    'scripts/dev/smoke-export.mjs',
  ],
  imports: [],
  ops: [
    'libs/contract/src/extensions/dashboard-ops.installed.ts',
    'apps/api/src/composition/dashboard-ops.installed.ts',
    'apps/admin/src/features/system/{ops-monitor,webhooks}/**',
    'apps/admin/src/routes/_authenticated/system/{ops-monitor,webhooks}.tsx',
  ],
  departments: [],
}
// 跨域集成套件直接构造这些模块的路由、SQL 表或权限夹具。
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
  'apps/api/src/testing/ai-department-fixture.ts': ['ai', 'departments', 'exports'],
  'apps/api/src/testing/user-membership.ts': ['departments'],
  'libs/authz/src/ai-actions.test.ts': ['ai'],
  'libs/contract/src/contracts.test.ts': ['ai', 'departments', 'exports', 'ops'],
  'libs/db/src/db.test.ts': ['departments', 'exports'],
}
export function excludedModules(value, preset) {
  const modules = new Set(preset === 'without-import-export' ? ['exports', 'imports'] : [])
  if (value !== undefined) {
    for (const id of value.split(',').map((part) => part.trim())) {
      if (!Object.hasOwn(extras, id)) {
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
  return fixtures.concat(
    [...modules].flatMap((id) => [
      `apps/api/src/features/${id}/**`,
      `libs/contract/src/domains/${id}/**`,
      `libs/db/src/schema/${id}*.ts`,
      `apps/admin/src/features/system/${id}/**`,
      `apps/admin/src/routes/_authenticated/system/${id}.tsx`,
      `apps/admin/src/config/${id}.installed.ts`,
      ...extras[id],
    ]),
  )
}
