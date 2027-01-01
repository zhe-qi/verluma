import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'

/** 使用 git diff --no-renames --name-status -z，重命名两端均参与归属判断。 */
export async function readMatrixChanges(path) {
  if (!path) {
    return undefined
  }
  try {
    const fields = new TextDecoder('utf-8', { fatal: true })
      .decode(await readFile(path))
      .split('\0')
    if (fields.pop() !== '' || fields.length === 0 || fields.length % 2 !== 0) {
      return undefined
    }
    const changes = []
    for (let index = 0; index < fields.length; index += 2) {
      const status = fields[index]
      const file = fields[index + 1]
      if (
        !['A', 'M', 'D'].includes(status) ||
        !file ||
        file.startsWith('-') ||
        file.includes('\\') ||
        file.split('/').some((part) => !part || part === '.' || part === '..')
      ) {
        return undefined
      }
      changes.push({ status, path: file })
    }
    return changes
  } catch (error) {
    console.warn('无法读取变更清单，将执行完整验证。', error.message)
    return undefined
  }
}

// 只把开关交给工作流，文件名始终经参数数组传递。
export function ciChecks(changes, matrix) {
  const paths = changes?.map(({ path }) => path) ?? []
  const has = (pattern) => paths.some((path) => pattern.test(path))
  const scopes = matrix?.testScopes
  const units = !scopes || scopes.core || scopes.modules.length > 0 || !!scopes.extra?.length
  const full = matrix?.mode === 'full'
  const matrixNative =
    full ||
    !!matrix?.scenarios.some(
      ({ selected }) => selected.includes('csv') || selected.includes('excelize'),
    )
  return {
    full,
    // 派生工程没有装配矩阵，部署预设仍按实际变更验证。
    deploy:
      full ||
      !changes ||
      has(
        /^(?:apps\/api\/dev\/deployment-check(?:\.mjs$|\/)|scripts\/(?:deploy\/|verify\/ci\.mjs$)|\.github\/workflows\/ci\.yml$|(?:apps\/admin\/)?Dockerfile$|\.env\.example$)/,
      ),
    units,
    tools:
      !changes ||
      has(
        /^(?:scripts\/(?:mcp|dev|verify|upgrade|codegen|template|tests)\/|libs\/registry-plugin\/|(?:pnpm-|package\.json)|\.github\/workflows\/ci\.yml)/,
      ),
    // 源仓知识库单测覆盖两种表格，即便派生装配只验证不带表格的知识库。
    buildNative:
      !scopes ||
      scopes.core ||
      scopes.modules.includes('context-engine') ||
      matrixNative ||
      !!scopes.extra?.length,
    native: !scopes || has(/^libs\/(?:excelize|csv)\//),
    pdf: !scopes || scopes.modules.includes('printing') || has(/^libs\/contract\/src\/core\//),
    matrixNative,
  }
}

export async function uiChecks(changes) {
  if (!changes) {
    return ['test:browser', 'test:e2e'].map((command) => ['--filter', '@verluma/admin', command])
  }
  const { readDomainIndex } = await import('@verluma/registry-plugin')
  const { plan } = await import('./verify.ts')
  const index = await readDomainIndex(process.cwd())
  const previous = plan(changes, index, { local: false })
  const current = plan(changes, index, { inspectDiff: false })
  const steps = []
  for (const task of ['test:browser', 'test:e2e']) {
    const files = (result) =>
      task === 'test:browser' ? result.browser : result.e2e.map((item) => item.file)
    const before = new Set(files(previous))
    const after = new Set(files(current))
    const union = before.union(after)
    if (import.meta.main && union.size) {
      console.log(
        task,
        JSON.stringify({
          added: [...after.difference(before)],
          retained: [...before.difference(after)],
          localScenarios:
            task === 'test:e2e' ? current.e2e.filter((item) => item.tags.length) : undefined,
        }),
      )
    }
    if (union.size) {
      steps.push([
        '--filter',
        '@verluma/admin',
        task,
        ...(union.has('*') ? [] : [...union].map((file) => file.slice('apps/admin/'.length))),
      ])
    }
  }
  return steps
}

// 仅用当前版本仍存在的最近一个业务文件模拟单文件修改，不把导入关系当作失败证据。
async function auditImpact() {
  const paths = execFileSync(
    'git',
    [
      'log',
      '-1',
      '--no-merges',
      '--format=',
      '--name-only',
      '-z',
      '--diff-filter=AM',
      '--',
      ':(glob)apps/api/src/features/**/logic.ts',
      ':(glob)apps/api/src/features/**/service.ts',
    ],
    { encoding: 'utf8' },
  )
  const path = paths.split('\0').find((file) => file && existsSync(file))
  if (!path) {
    console.log('没有可抽查的业务文件')
    return
  }
  const { readDomainIndex } = await import('@verluma/registry-plugin')
  const { plan } = await import('./verify.ts')
  const { compareTests } = await import('./compare-tests.ts')
  const changes = [{ path, status: 'M' }]
  const { steps } = plan(changes, await readDomainIndex(process.cwd()), { inspectDiff: false })
  const result = await compareTests(changes, steps)
  if (!result || (!result.recorded.comparableInPlan && !result.recorded.matches)) {
    console.warn('::warning::没有可比较的根单测运行记录')
    return
  }
  const { recorded } = result
  console.log(JSON.stringify({ path, discovered: result.discovered, recorded }))
  if (recorded.outsidePlan.length || recorded.outsidePrPlan?.length) {
    console.warn('::warning::运行记录中存在选测范围外的依赖，请核对相关断言')
  }
}

if (import.meta.main) {
  const [file, mode] = process.argv.slice(2)
  if (file === '--audit-impact') {
    await auditImpact()
  } else if (mode === '--ui' || file === '--all-ui') {
    const steps = await uiChecks(file === '--all-ui' ? undefined : await readMatrixChanges(file))
    if (steps.length) {
      const pnpm = (...args) => execFileSync('pnpm', args, { stdio: 'inherit' })
      pnpm('--filter', '@verluma/admin', 'exec', 'playwright', 'install', '--with-deps', 'chromium')
      for (const step of steps) {
        pnpm(...step)
      }
    }
  } else {
    const { BASE_SHA: base, HEAD_SHA: head } = process.env
    let diff = Buffer.alloc(0)
    if ([base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha))) {
      try {
        diff = execFileSync('git', [
          'diff',
          '--no-renames',
          '--name-status',
          '-z',
          base + '...' + head,
          '--',
        ])
      } catch {
        console.warn('无法读取 PR 差异，运行完整验证')
      }
    }
    await writeFile(file, diff)
    const changes = await readMatrixChanges(file)
    // 派生工程不带模板工具，沿用完整根单测。
    const matrix = existsSync('scripts/template/modules.mjs')
      ? (await import('../template/modules.mjs')).planTemplateMatrix(changes)
      : undefined
    for (const [key, value] of Object.entries(ciChecks(changes, matrix))) {
      console.log(key + '=' + value)
    }
  }
}
