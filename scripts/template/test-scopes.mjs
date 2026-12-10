import { execFileSync } from 'node:child_process'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { moduleDependencies } from './modules.gen.mjs'
import { planTemplateMatrix, readMatrixChanges, testModulesForPath } from './modules.mjs'

export function selectScopeTests(files, scopes) {
  if (scopes === null) {
    return files
  }
  const selected = new Set(scopes.modules)
  return files.filter((file) => {
    const owners = testModulesForPath(file)
    return owners.length === 0 ? scopes.core : owners.some((id) => selected.has(id))
  })
}

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'name-status0': { type: 'string' }, plan: { type: 'boolean' } },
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
  const scopes =
    diff === undefined
      ? { core: positionals.includes('core'), modules: positionals.filter((id) => id !== 'core') }
      : planTemplateMatrix(await readMatrixChanges(diff)).testScopes
  const root = resolve(import.meta.dirname, '../..')
  // 以当前 Vitest 配置实际发现的用例为准，单测、浏览器和 E2E 各有自己的入口。
  const listed = JSON.parse(
    execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly', '--json'], {
      cwd: root,
      encoding: 'utf8',
    }),
  )
  const files = selectScopeTests(
    listed.map(({ file }) => relative(root, file)),
    scopes,
  )
  if (values.plan) {
    console.log(JSON.stringify({ scopes, files }))
    return
  }
  console.log(
    `单测范围：${scopes ? [scopes.core && 'core', ...scopes.modules].filter(Boolean).join(', ') : '全部'}（${files.length} 个测试文件）`,
  )
  if (files.length > 0) {
    execFileSync('pnpm', ['test', ...files], { cwd: root, stdio: 'inherit' })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await run()
}
