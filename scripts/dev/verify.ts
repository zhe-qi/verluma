import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { readDomainIndex } from '@verluma/registry-plugin'

import { runScript, tryAsync } from '../effect-script.ts'

type Change = { path: string; status: 'A' | 'M' | 'D' }

function changesSince(base: string): Change[] {
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)
  // HEAD 覆盖暂存与工作区，同一文件只验证最终落盘内容。空仓库按新增文件处理。
  const unborn =
    base === 'HEAD' &&
    spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' }).status !== 0
  const paths = new Set([
    ...git(
      ...(unborn
        ? ['ls-files', '--cached', '-z']
        : ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', base, '--']),
    ),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
  ])
  const previous = new Set(
    unborn ? [] : git('ls-tree', '-r', '--name-only', '-z', '--end-of-options', base),
  )
  return [...paths]
    .sort()
    .map((path) => ({ path, status: !existsSync(path) ? 'D' : previous.has(path) ? 'M' : 'A' }))
}

async function plan(changes: Change[]) {
  const paths = changes.map((c) => c.path)
  const steps: string[][] = []
  const has = (pattern: RegExp) => paths.some((path) => pattern.test(path))
  const template = existsSync('scripts/template/modules.mjs')
  const assembly =
    template &&
    has(
      /^(?:scripts\/(?:template\/|dev\/template-project\.ts)|libs\/registry-plugin\/|apps\/api\/src\/(?:composition\/|shared\/module-manifest\.ts)|apps\/admin\/src\/config\/)|(?:\/|\.)module\.ts$/,
    )
  const code = changes
    .filter((c) => /\.[cm]?[jt]sx?$/.test(c.path) && c.status !== 'D')
    .map((c) => c.path)
  if (code.some((file) => file.startsWith('-'))) {
    throw new Error('无法传递以短横线起始的文件名，请先重命名')
  }
  const docs = has(/\.mdx?$|^llms\.txt$|component-manifest\.json$|^scripts\/(?:mcp|codegen|dev)\//)
  if (docs) {
    steps.push(['agent:check'])
  }
  if (paths.every((path) => /\.mdx?$|^llms\.txt$|component-manifest\.json$/.test(path))) {
    return { steps, domains: [] as string[] }
  }
  const db = has(/^libs\/db\//)
  const contracts = has(/^libs\/contract\/|^libs\/authz\//)
  const admin = has(/^apps\/admin\//)
  const global = has(
    /^(?:package\.json|pnpm-|vite\.config|vitest\.config|tsconfig|\.ox|knip\.json)|\/package\.json$/,
  )
  if (assembly || global || db || contracts || changes.some((c) => c.status === 'D')) {
    steps.push(['check:static'])
  } else {
    if (admin) {
      steps.push(['--filter', '@verluma/admin', 'typecheck'])
    }
    if (has(/^apps\/api\/|^libs\//)) {
      steps.push(['gen:check'], ['exec', 'tsc', '--noEmit'])
    }
    if (code.length) {
      steps.push(['lint', ...code])
    }
  }
  if (db) {
    steps.push(['--filter', '@verluma/db', 'db:check-ddl'])
  }
  if (contracts || assembly || has(/\/(?:router|permissions|module)\.ts$/)) {
    steps.push(['--filter', '@verluma/authz', 'authz:validate'])
  }
  const units = new Set<string>()
  const browser = new Set<string>()
  const e2e = new Set<string>()
  const targets = new Set<string>()
  const addTest = (file: string) => {
    if (file.includes('.browser.test.')) {
      browser.add(file)
    } else if (file.endsWith('.spec.ts')) {
      e2e.add(file)
    } else if (/\.test\.[cm]?[jt]sx?$/.test(file) && !file.startsWith('scripts/template/')) {
      units.add(file)
    }
  }
  for (const path of code) {
    addTest(path)
  }
  const index = await readDomainIndex(process.cwd())
  const touchesAi = has(/^apps\/api\/src\/features\/.+\/ai(?:\.(?:repo|service|logic))?\.ts$/)
  if (contracts || has(/\/router\.ts$/)) {
    for (const file of [
      'libs/contract/src/contracts.test.ts',
      'libs/authz/src/authz.test.ts',
      'apps/api/src/contract-consistency.test.ts',
    ]) {
      if (existsSync(file)) {
        addTest(file)
      }
    }
  }
  if (has(/^libs\/registry-plugin\//)) {
    globSync('libs/registry-plugin/src/**/*.test.ts').forEach(addTest)
  }
  const specFiles = admin ? globSync('apps/admin/e2e/*.spec.ts').sort() : []
  for (const entry of index) {
    const roots = [entry.backend, entry.contract, ...entry.frontend].filter(Boolean)
    const touched = paths.filter(
      (path) => roots.some((root) => path.startsWith(root + '/')) || entry.routes.includes(path),
    )
    if (!touched.length && !(touchesAi && entry.id === 'ai')) {
      continue
    }
    targets.add(entry.domain)
    const uiOnly = touched.length > 0 && touched.every((path) => path.startsWith('apps/admin/'))
    if (touched.some((path) => path.startsWith('apps/admin/'))) {
      const specs = specFiles.filter((file) =>
        new RegExp('^apps/admin/e2e/' + RegExp.escape(entry.id) + '(?:-|\\.)').test(file),
      )
      const smoke = 'apps/admin/e2e/smoke.spec.ts'
      if (!specs.length && specFiles.includes(smoke)) {
        specs.push(smoke)
      }
      specs.forEach(addTest)
    }
    if (
      touched.length > 0 &&
      touched.every((p) => p.endsWith('/logic.ts')) &&
      entry.tests.some((p) => /\/logic(?:\.property)?\.test\.ts$/.test(p))
    ) {
      entry.tests.filter((p) => /\/logic(?:\.property)?\.test\.ts$/.test(p)).forEach(addTest)
    } else {
      entry.tests.filter((path) => !uiOnly || path.startsWith('apps/admin/')).forEach(addTest)
    }
  }
  const shared =
    global ||
    db ||
    has(
      /^libs\/(?:authz|contract\/src\/(?:core|extensions))\/|^apps\/api\/src\/(?:shared|infra|http|composition)\/|^apps\/admin\/src\/(?:components|lib|hooks|config)\//,
    )
  const needsTests = has(
    /^(?:apps\/(?:api|admin)|libs)\/.*\.[cm]?[jt]sx?$|^scripts\/(?:ai-eval|oxlint-verluma-plugin)/,
  )
  if (template && (assembly || shared)) {
    steps.push(['test:scope', '--name-status0', '<changes>'])
  } else if (shared || (needsTests && !units.size && !browser.size && !e2e.size)) {
    steps.push(['test'])
  } else if (units.size) {
    steps.push(['test', ...[...units].sort()])
  }
  if (has(/^apps\/admin\/src\/(?:components|lib|hooks|config)\//)) {
    steps.push(['--filter', '@verluma/admin', 'test:browser'])
  } else if (browser.size) {
    steps.push([
      '--filter',
      '@verluma/admin',
      'test:browser',
      ...[...browser].map((p) => p.slice('apps/admin/'.length)),
    ])
  }
  if (e2e.size) {
    steps.push([
      '--filter',
      '@verluma/admin',
      'test:e2e',
      ...[...e2e].map((p) => p.slice('apps/admin/'.length)),
    ])
  }
  if (assembly) {
    steps.push(['template:check', '--tagsFilter', '!preset'])
    steps.push(['exec', 'node', 'scripts/template/verify-matrix.ts', '--name-status0', '<changes>'])
  } else if (template && has(/^scripts\/dev\/(?:context|verify|agent-check|agent-eval)\.ts$/)) {
    steps.push(['template:check', 'scripts/template/agent-workflow.test.mjs'])
  }
  if (!steps.length) {
    steps.push(['check:static'])
  }
  return { steps, domains: [...targets] }
}

await runScript(
  tryAsync(async () => {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        changed: { type: 'boolean' },
        base: { type: 'string' },
        plan: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    })
    if (
      (values.changed && positionals.length) ||
      (!values.changed && !positionals.length) ||
      (!values.changed && values.base)
    ) {
      throw new Error(
        '用法：pnpm verify --changed [--base <ref>] 或 pnpm verify <文件...> [--plan] [--json]',
      )
    }
    const changes = values.changed
      ? changesSince(values.base ?? 'HEAD')
      : positionals.map((file) => {
          const path = relative(process.cwd(), resolve(file)).replaceAll('\\', '/')
          if (
            !path ||
            path.startsWith('../') ||
            isAbsolute(path) ||
            !existsSync(path) ||
            !statSync(path).isFile() ||
            path.startsWith('-')
          ) {
            throw new Error('无效项目文件：' + file)
          }
          return { path, status: 'M' as const }
        })
    const result = await plan(changes)
    const report = { changes, ...result, completed: 0, status: values.plan ? 'planned' : 'passed' }
    if (!values.json) {
      console.log(
        result.steps.map((step) => 'pnpm ' + step.join(' ')).join('\n') || '没有需要验证的改动',
      )
    }
    if (!values.plan) {
      const dir = mkdtempSync(join(tmpdir(), 'verluma-verify-'))
      try {
        const diff = join(dir, 'changes')
        writeFileSync(diff, changes.map((c) => c.status + '\0' + c.path + '\0').join(''))
        for (const step of result.steps) {
          const run = spawnSync(
            'pnpm',
            step.map((arg) => (arg === '<changes>' ? diff : arg)),
            { stdio: ['inherit', values.json ? 2 : 1, 2] },
          )
          if (run.status !== 0) {
            if (run.error) {
              console.error(run.error.message)
            }
            report.status = 'failed'
            break
          }
          report.completed++
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    if (values.json) {
      console.log(JSON.stringify(report))
    }
    return report.status === 'failed' ? 1 : 0
  }),
)
