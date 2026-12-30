import { execFileSync } from 'node:child_process'
import { existsSync, globSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { cruise, type IModule } from 'dependency-cruiser'

const api = '^apps/api/src/'
const feature = api + 'features/'
const repo = '/(ai[.])?repo[.]ts$'
const featureIO = feature + '.+/(ai[.])?(repo|service|router|tasks)[.]ts$'
const database = ['^libs/db/', '(^|/)node_modules/(drizzle-orm|postgres|pg|@effect/sql-pg)/']
const rules = [
  {
    name: 'logic-no-io',
    comment:
      '纯逻辑加载了副作用模块。将常量、纯函数独立出来，IO 留给服务和仓储，仅需类型时用 import type。',
    from: { path: api + '.*/(ai[.])?logic[.]ts$' },
    to: {
      reachable: true,
      path: [
        ...database,
        api + '(infra|http)/',
        featureIO,
        '^libs/runtime/src/bootstrap[.]ts$',
        '^libs/authz/src/evaluator[.]ts$',
        '^(fs(/promises)?|child_process|net|tls|http|https|http2|dgram)$',
      ],
    },
  },
  {
    name: 'no-static-cycle',
    comment: '模块初始化存在循环。将双向引用的值下沉到独立模块，类型引用改用 import type。',
    from: {},
    to: { circular: true, viaOnly: { dependencyTypesNot: ['dynamic-import' as const] } },
  },
  {
    name: 'no-unresolved',
    comment: '依赖无法解析。检查路径大小写、imports/exports、工作区安装和 pnpm gen 产物。',
    from: {},
    to: { couldNotResolve: true },
  },
  {
    name: 'shared-no-feature-io',
    comment: '共享模块直接绑定了切片的副作用层。通过模块清单和生成的注册表注入实现。',
    from: { path: api + 'shared/' },
    to: { path: featureIO },
  },
  {
    name: 'private-repo',
    comment: '仓储只供本切片使用。跨切片调用目标服务，移除仓储转发。',
    from: { path: feature + '(.+)/[^/]+$' },
    to: { path: feature + '.+' + repo, pathNot: feature + '$1' + repo },
  },
  {
    name: 'router-no-storage',
    comment: '路由直接访问存储。将查询交给业务服务或查询入口。',
    from: { path: feature + '.+/router[.]ts$' },
    to: { path: [...database, feature + '.+' + repo, api + 'infra/db[.]layer[.]ts$'] },
  },
  {
    name: 'service-no-router',
    comment: '服务反向依赖路由。将请求绑定留在路由，把共用逻辑移到服务或纯模块。',
    from: { path: feature + '.+/(ai[.])?service[.]ts$' },
    to: { path: feature + '.+/router[.]ts$', reachable: true },
  },
]

// reachable 不能按途经模块截断。仓储可使用数据库端口和装配后的数据范围策略，
// 但不能通过另一条路径加载端口背后的服务。按起点广度优先，保留到每个目标的最短路径。
function* repoFindings(modules: IModule[]) {
  const graph = new Map(modules.map((m) => [m.source, m.dependencies]))
  const origin = new RegExp(feature + '.+' + repo)
  const inbound = new RegExp(feature + '.+/(ai[.])?(service|router)[.]ts$')
  for (const from of graph.keys()) {
    if (!origin.test(from)) {
      continue
    }
    const paths = new Map([[from, [from]]])
    for (const [file, path] of paths) {
      if (
        file.startsWith('apps/api/src/infra/') ||
        inbound.test(file) ||
        file === 'libs/authz/src/evaluator.ts'
      ) {
        yield {
          rule: 'repo-no-effects',
          path,
          advice: '仓储加载了其他副作用端口。只保留数据库操作，把鉴权、缓存和服务编排移到服务层。',
        }
        continue
      }
      for (const { resolved: to } of graph.get(file) ?? []) {
        if (
          paths.has(to) ||
          to === 'apps/api/src/infra/db.layer.ts' ||
          to === 'apps/api/src/composition/scope-strategy.gen.ts'
        ) {
          continue
        }
        if (to.startsWith('apps/api/src/') || to.startsWith('libs/authz/src/')) {
          paths.set(to, [...path, to])
        }
      }
    }
  }
}

async function analyze(sources: string[], admin: boolean) {
  const { output } = await cruise(
    sources,
    {
      validate: true,
      ruleSet: { forbidden: rules.map((rule) => ({ ...rule, severity: 'error' })) },
      // 工作区库从自身源码出发分析，管理台只需解析到包入口。
      doNotFollow: { path: admin ? '(^|/)node_modules/|^libs/' : '(^|/)node_modules/' },
      tsPreCompilationDeps: false,
      ...(admin && { tsConfig: { fileName: 'apps/admin/tsconfig.app.json' } }),
      enhancedResolveOptions: {
        exportsFields: ['exports'],
        conditionNames: admin
          ? ['browser', 'module', 'import', 'default']
          : ['node', 'import', 'default'],
      },
    },
    {},
    // 仅含内联 type 的导入在 Node 中保留模块加载，在管理台由 Vite 擦除。
    { tsConfig: { options: { module: 'esnext', target: 'esnext', verbatimModuleSyntax: !admin } } },
  )
  if (
    typeof output === 'string' ||
    !sources.length ||
    output.summary.totalDependenciesCruised === undefined
  ) {
    throw new Error('没有取得依赖图，请检查工作目录和工具版本')
  }
  const scanned = new Set(output.modules.map((m) => m.source))
  const missing = sources.find((source) => !scanned.has(source))
  if (missing) {
    throw new Error('源码未进入依赖图，请检查解析器和扫描范围 ' + missing)
  }
  const { totalDependenciesCruised, violations } = output.summary
  const advice = new Map(rules.map(({ name, comment }) => [name, comment]))
  const findings = violations.map(({ rule, from, to, via, cycle }) => ({
    rule: rule.name,
    path: [from, ...(via ?? cycle ?? [{ name: to }]).map((step) => step.name)],
    advice: advice.get(rule.name),
  }))
  if (!admin) {
    findings.push(...repoFindings(output.modules))
  }
  return { scanned, totalDependenciesCruised, findings }
}

async function check() {
  if (!existsSync('apps/admin/src/paraglide/messages.js')) {
    execFileSync('pnpm', ['--filter', '@verluma/admin', 'i18n:compile'], {
      stdio: ['ignore', 2, 2],
    })
  }
  // 只过滤扫描起点，生产代码实际导入的测试辅助模块仍须跟踪。
  const sources = globSync([
    'apps/{api,admin}/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    'libs/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  ])
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !/[.](test|spec|d)[.][cm]?[jt]sx?$|\/testing\//.test(file))
  const isAdmin = (file: string) => file.startsWith('apps/admin/')
  const node = await analyze(
    sources.filter((file) => !isAdmin(file)),
    false,
  )
  const admin = await analyze(sources.filter(isAdmin), true)
  return {
    sources: sources.length,
    totalCruised: node.scanned.union(admin.scanned).size,
    totalDependenciesCruised: node.totalDependenciesCruised + admin.totalDependenciesCruised,
    findings: [...node.findings, ...admin.findings],
  }
}

const { values } = parseArgs({ options: { json: { type: 'boolean' } } })
try {
  const result = await check()
  const { findings } = result
  if (values.json) {
    console.log(JSON.stringify(result))
  } else {
    const groups = Map.groupBy(findings, ({ rule, path }) =>
      JSON.stringify([rule, path[0], path[1]]),
    )
    console.log(
      `架构检查覆盖 ${result.sources} 个源文件、${result.totalCruised} 个模块、${result.totalDependenciesCruised} 条依赖，发现 ${findings.length} 条违规（${groups.size} 组）`,
    )
    for (const group of groups.values()) {
      const sample = group.reduce((a, b) => (a.path.length <= b.path.length ? a : b))
      console.error(
        `[${sample.rule}] ${sample.path.join(' → ')}（${group.length} 条）\n  ${sample.advice}`,
      )
    }
    if (groups.size < findings.length) {
      console.error('查看全部违规路径请运行 pnpm arch --json')
    }
  }
  process.exitCode = findings.length ? 1 : 0
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (values.json) {
    console.log(JSON.stringify({ error: message }))
  } else {
    console.error('架构检查未完成，' + message)
  }
  process.exitCode = 2
}
