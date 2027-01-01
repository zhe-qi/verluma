import { execFileSync } from 'node:child_process'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { moduleDependencies } from './modules.gen.mjs'
import { planTemplateMatrix, testModulesForPath } from './modules.mjs'

/** 与执行入口共用 testScopes。装配矩阵扩大到 full 时，单测仍可能只需部分模块。 */
export function describeScope(changes) {
  const { testScopes } = planTemplateMatrix(changes)
  if (testScopes) {
    const modules = testScopes.core ? ['core', ...testScopes.modules] : testScopes.modules
    return { all: false, modules, widePaths: [] }
  }
  // 只有全量回退才追溯原因。独立生成物也会触发全量，但有源码归属时只标出未知路径。
  const candidates = []
  let source
  for (const change of changes ?? []) {
    const scopes = planTemplateMatrix([change]).testScopes
    if (!scopes) {
      candidates.push(change)
    } else if (scopes.core || scopes.modules.length) {
      source = change
    }
  }
  const widePaths = candidates
    .filter((change) => !source || !planTemplateMatrix([source, change]).testScopes)
    .map((change) => change.path)
  return { all: true, modules: [], widePaths: [...new Set(widePaths)] }
}

export function selectScopeTests(files, scopes) {
  if (scopes === null) {
    return files
  }
  const selected = new Set(scopes.modules)
  return files.filter((file) => {
    if (scopes.extra?.includes(file)) {
      return true
    }
    const owners = testModulesForPath(file)
    return owners.length === 0 ? scopes.core : owners.some((id) => selected.has(id))
  })
}

function resolveTests(discovered, scopes, includes = []) {
  const extra = new Set([...(scopes?.extra ?? []), ...includes])
  for (const file of extra) {
    if (!discovered.includes(file)) {
      throw new Error('Vitest 未收集到指定的回归测试 ' + file)
    }
  }
  if (scopes && extra.size) {
    scopes.extra = [...extra]
  }
  const files = selectScopeTests(discovered, scopes)
  return { files, scopes }
}

export function testsForChanges(discovered, changes, includes) {
  return resolveTests(discovered, planTemplateMatrix(changes).testScopes, includes)
}

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'name-status0': { type: 'string' },
      plan: { type: 'boolean' },
      include: { type: 'string', multiple: true },
      report: { type: 'string' },
    },
  })
  const diff = values['name-status0']
  if (diff === undefined ? positionals.length === 0 : positionals.length > 0) {
    throw new Error('请指定 core、模块名，或使用 --name-status0 读取 PR 的变更清单')
  }
  for (const id of positionals) {
    if (id !== 'core' && !Object.hasOwn(moduleDependencies, id)) {
      throw new Error(`未知的测试模块：${id}`)
    }
  }
  const root = resolve(import.meta.dirname, '../..')
  // 以当前 Vitest 配置实际发现的用例为准，单测、浏览器和 E2E 各有自己的入口。
  const listed = JSON.parse(
    execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly', '--json'], {
      cwd: root,
      encoding: 'utf8',
    }),
  )
  const discovered = listed.map(({ file }) => relative(root, file).replaceAll('\\', '/'))
  const { readMatrixChanges } = await import('../verify/ci.mjs')
  const { files, scopes } =
    diff === undefined
      ? resolveTests(
          discovered,
          {
            core: positionals.includes('core'),
            modules: positionals.filter((id) => id !== 'core'),
          },
          values.include,
        )
      : testsForChanges(discovered, await readMatrixChanges(diff), values.include)
  if (values.plan) {
    console.log(JSON.stringify({ scopes, files }))
    return
  }
  console.log(
    `单测范围：${scopes ? [scopes.core && 'core', ...scopes.modules].filter(Boolean).join(', ') : '全部'}（${files.length} 个测试文件）`,
  )
  if (files.length > 0) {
    const args = ['test', ...files]
    if (values.report) {
      args.push(
        '--experimental.recordDependencies',
        '--reporter=default',
        '--reporter=json',
        '--outputFile.json=' + values.report,
      )
    }
    execFileSync('pnpm', args, { cwd: root, stdio: 'inherit' })
  }
}

if (import.meta.main) {
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
