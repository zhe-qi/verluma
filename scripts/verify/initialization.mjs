import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { describeTemplateFile } from '../template/delivery.ts'
import { bindingSources, moduleDeliverables } from '../template/modules.gen.mjs'
import { guardExemptTables, moduleClosure, tableModules } from '../template/modules.mjs'
import { readProjectLock } from '../upgrade/upgrade-catalog.ts'
import { hasModules, optionalPackages } from '../upgrade/upgrade-source.ts'
import { git, revision } from '../upgrade/verluma.ts'

const source = resolve(import.meta.dirname, '../..')
const read = (root, path) => readFileSync(join(root, path), 'utf8')
const matches = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1])

// 路由文件名与实际 URL 可能不同。按导入别名关联运行时的 path，忽略无路径布局。
function routeTree(root, selected) {
  const tree = read(root, 'apps/admin/src/routeTree.gen.ts')
  const imports = new Map()
  for (const [, name, file] of tree.matchAll(
    /import \{ Route as ([\w$]+) \} from ['"]\.\/routes\/([^'"]+)['"]/g,
  )) {
    imports.set(name, file)
  }
  const paths = []
  for (const [, name, body] of tree.matchAll(/([\w$]+)\.update\(\{([^}]*)\}/g)) {
    const path = /\bpath:\s*['"]([^'"]+)['"]/.exec(body)?.[1]
    const file = imports.get(name)
    if (path && (!selected || selected.includes(file))) {
      paths.push(file + '#' + path)
    }
  }
  if (!paths.length) {
    throw new Error('无法识别管理台运行时路由')
  }
  return { routes: [...imports.values()], paths }
}

function catalog(root) {
  const section = read(root, 'pnpm-workspace.yaml')
    .split('\ncatalog:')[1]
    ?.split(/\n[^\s#]/)[0]
  if (!section) {
    throw new Error('无法识别工作区依赖目录')
  }
  return matches(section, /^  ['"]?([^'":\s#]+)['"]?: /gm)
}

export function checkTarget(ids) {
  if (
    !Array.isArray(ids) ||
    !ids.every((id) => typeof id === 'string' && Object.hasOwn(moduleDeliverables, id))
  ) {
    throw new Error('目标记录必须是仅含已知可选模块 ID 的 JSON 数组')
  }
  const selected = new Set(ids)
  if (selected.size !== ids.length) {
    throw new Error('目标记录中存在重复模块')
  }
  const missing = moduleClosure(ids).filter((id) => !selected.has(id))
  if (missing.length) {
    throw new Error('目标缺少必要模块：' + missing.join(', '))
  }
  if (selected.has('enterprise-identity') && !selected.has('departments')) {
    throw new Error('企业身份登录与同步需要 departments')
  }
  if (selected.has('exports') && !tableModules.some((id) => selected.has(id))) {
    throw new Error('导入导出中心至少需要一种表格引擎')
  }
  return selected
}

// 完整上游是唯一参照。只读核对新工程，不加载副本的程序或以其锁文件代替用户目标。
export function expectedInventory(ids) {
  const selected = checkTarget(ids)
  const modules = new Set()
  const tables = []
  const enums = []
  const forcedRls = []
  const routes = []
  const api = []
  const bindings = []
  const files = []
  const knownFiles = []
  const paths = git(source, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .output.toString()
    .split('\0')
  for (const file of paths) {
    if (!file || !existsSync(join(source, file))) {
      continue
    }
    const rule = describeTemplateFile(file)
    if (rule?.kind !== 'source') {
      continue
    }
    const tracked = rule.modules.length || rule.anyOf || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    if (tracked) {
      knownFiles.push(file)
    }
    if (!hasModules(rule, selected)) {
      continue
    }
    if (tracked) {
      files.push(file)
    }
    const feature = /^apps\/api\/src\/features\/([^/_][^/]*)\/[^/]+\.ts$/.exec(file)?.[1]
    const plugin = /^apps\/api\/src\/http\/plugins\/([\w-]+)\.module\.ts$/.exec(file)?.[1]
    if (feature || plugin) {
      modules.add(feature ?? plugin)
    }
    if (file.startsWith('libs/db/src/schema/') && file.endsWith('.ts')) {
      const schema = read(source, file)
      tables.push(...matches(schema, /\bpgTable(?:\.withRLS)?\(\s*['"]([^'"]+)['"]/g))
      forcedRls.push(...matches(schema, /\bpgTable\.withRLS\(\s*['"]([^'"]+)['"]/g))
      enums.push(...matches(schema, /\bpgEnum\(\s*['"]([^'"]+)['"]/g))
    }
    const route = /^apps\/admin\/src\/routes\/(.+)\.tsx?$/.exec(file)
    if (route) {
      routes.push(route[1])
    }
    const contract = /^libs\/contract\/src\/domains\/(.+\/(?:admin|client|public))\.ts$/.exec(file)
    if (contract) {
      api.push(contract[1])
    }
  }
  for (const [file] of bindingSources) {
    if (files.includes(file)) {
      bindings.push(file)
    }
  }
  const dependencies = []
  const excluded = new Set()
  for (const [path, packages] of Object.entries(optionalPackages)) {
    const pkg = JSON.parse(read(source, path))
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (!Object.hasOwn(packages, name) || packages[name].some((id) => selected.has(id))) {
        dependencies.push(path + '#' + name)
      } else {
        excluded.add(name)
      }
    }
  }
  return {
    modules: [...modules],
    routes,
    paths: routeTree(source, routes).paths,
    api,
    routers: [...new Set(api.map((entry) => entry.split('/')[0]))],
    tables,
    forcedRls,
    enums,
    bindings,
    dependencies,
    catalog: catalog(source).filter((name) => !excluded.has(name)),
    files,
    knownFiles,
    lockDependencies: dependencies,
    guardExempt: guardExemptTables(selected),
    lockModules: ids,
  }
}

function migration(root, kind) {
  const files = globSync('libs/db/migrations/*_' + kind + '/migration.sql', { cwd: root })
  if (files.length !== 1) {
    throw new Error('需要唯一的空库基线迁移：' + kind)
  }
  return read(root, files[0])
}

export function inspectInitialization(root, ids) {
  const expected = expectedInventory(ids)
  const { lock } = readProjectLock(root)
  const commit = revision(source, 'HEAD', 'commit')
  const errors = []
  if (
    lock.sourceDirty ||
    lock.baselineCommit !== commit ||
    lock.baselineTree !== revision(source, commit, 'tree')
  ) {
    errors.push('上游锁与干净基线不符')
  }
  const registry = read(root, 'apps/api/src/composition/modules.gen.ts')
  const installed = /const installedModuleIds = \[([^\]]*)\]/.exec(registry)
  if (!installed) {
    throw new Error('无法识别已安装模块注册表')
  }
  const init = migration(root, 'init')
  const custom = migration(root, 'custom')
  migration(root, 'comment')
  if (globSync('libs/db/migrations/*/migration.sql', { cwd: root }).length !== 3) {
    errors.push('空库中存在额外迁移')
  }
  const dependencies = []
  const lockDependencies = []
  const pnpm = read(root, 'pnpm-lock.yaml')
  for (const path of Object.keys(optionalPackages)) {
    const pkg = JSON.parse(read(root, path))
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      dependencies.push(path + '#' + name)
    }
    const importer =
      pnpm.split('\n  ' + path.split('/package.json')[0] + ':')[1]?.split(/\n  \S/)[0] ?? ''
    for (const name of matches(importer, /^ {6}['"]?([^'":\s]+)['"]?:\s*$/gm)) {
      lockDependencies.push(path + '#' + name)
    }
  }
  const bindings = []
  for (const [file] of bindingSources) {
    const generated = read(root, file.replace('.installed.ts', '.gen.ts'))
    const name = file.split('/').at(-1)
    if (generated.includes('./' + name)) {
      bindings.push(file)
    } else if (!generated.includes('./' + name.replace('.installed.', '.absent.'))) {
      errors.push('绑定无效：' + file)
    }
  }
  const files = expected.knownFiles.filter((file) => existsSync(join(root, file)))
  const actual = {
    modules: matches(installed[1], /['"]([^'"]+)['"]/g),
    ...routeTree(root),
    api: matches(
      read(root, 'libs/contract/src/domains.gen.ts'),
      /^import .* from ['"]\.\/domains\/([^'"]+)\.ts['"]/gm,
    ),
    routers: matches(
      read(root, 'apps/api/src/composition/routers.gen.ts'),
      /from ['"]#features\/([^'"]+)\/router['"]/g,
    ),
    forcedRls: matches(custom, /^ALTER TABLE "([^"]+)" FORCE ROW LEVEL SECURITY/gm),
    tables: matches(init, /^CREATE TABLE "([^"]+)"/gm),
    enums: matches(init, /^CREATE TYPE "([^"]+)" AS ENUM/gm),
    guardExempt: matches(/AND table_name NOT IN \(([^)]*)\)/.exec(custom)?.[1] ?? '', /'([^']+)'/g),
    lockModules: lock.modules,
    bindings,
    dependencies,
    catalog: catalog(root),
    lockDependencies,
    files,
  }
  const differences = {}
  for (const [key, entries] of Object.entries(actual)) {
    const want = new Set(expected[key])
    const got = new Set(entries)
    const missing = [...want.difference(got)].sort((a, b) => a.localeCompare(b, 'en'))
    const unexpected = [...got.difference(want)].sort((a, b) => a.localeCompare(b, 'en'))
    if (got.size !== entries.length) {
      errors.push('发现重复项：' + key)
    }
    if (missing.length || unexpected.length) {
      differences[key] = { missing, unexpected }
    }
  }
  return {
    ok: !errors.length && !Object.keys(differences).length,
    target: ids,
    modules: actual.modules,
    counts: Object.fromEntries(Object.entries(actual).map(([key, values]) => [key, values.length])),
    differences,
    errors,
  }
}

if (import.meta.main) {
  try {
    const [root, record, ...extra] = process.argv.slice(2)
    if (!root || !record || extra.length || realpathSync(root) === source) {
      throw new Error('请提供独立副本目录和目标记录文件')
    }
    const report = inspectInitialization(root, JSON.parse(readFileSync(record, 'utf8')))
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}
