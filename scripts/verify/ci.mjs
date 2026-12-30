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
      if (!['A', 'M', 'D'].includes(status) || !file) {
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
    full || !!matrix?.scenarios.some(({ selected }) => selected.includes('exports'))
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
        /^(?:scripts\/(?:mcp|dev|verify|upgrade|experiments|codegen|template)\/|libs\/registry-plugin\/|(?:pnpm-|package\.json)|\.github\/workflows\/ci\.yml)/,
      ),
    // 核心与跨域回归可能通过真实文件接口间接使用引擎。
    buildNative: !scopes || scopes.core || matrixNative || !!scopes.extra?.length,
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
  const { steps } = plan(changes, await readDomainIndex(process.cwd()), { local: false })
  return steps.filter(
    ([flag, pkg, task]) =>
      flag === '--filter' &&
      pkg === '@verluma/admin' &&
      (task === 'test:browser' || task === 'test:e2e'),
  )
}

if (import.meta.main) {
  const [file, mode] = process.argv.slice(2)
  if (mode === '--ui') {
    const steps = await uiChecks(await readMatrixChanges(file))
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
