import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

import { readTestEnv } from '../dev/test-env.ts'
import { changesSince, type Change } from './changes.ts'
import { matchesCase, type Case, type caseSummary } from './playwright.ts'
import { uiScenarios } from './scenarios.ts'
import type { Target } from './selection.ts'
import type { readSuites, runCheck } from './verify-report.ts'

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const workspace = digest(process.cwd())
const directory = join('.cache', 'verify', workspace)
const identity = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const guides = /^(?:docs\/.*\.mdx?|AGENTS\.md|README(?:\.\w+)?\.md)$/

// 只在本次执行或显式续跑时读取。未知改动使整个任务失效，绝不把其他任务当成本次结果。
export function snapshot(changes: Change[]) {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })
  if (head.status !== 0) {
    return null
  }
  const files: Record<string, string> = {}
  const context = createHash('sha256')
  context.update(
    JSON.stringify([
      workspace,
      head.stdout,
      process.version,
      process.platform,
      process.arch,
      process.env.npm_config_user_agent,
      process.env.PLAYWRIGHT_CHANNEL,
      process.env.CI,
      process.env.NODE_OPTIONS,
      Object.entries(process.env)
        .filter(([key]) => /^(?:VITE_|VITEST_|PLAYWRIGHT_|E2E_|VERLUMA_)/.test(key))
        .sort(([a], [b]) => a.localeCompare(b)),
    ]),
  )
  const task = new Set(changes.map((c) => c.path))
  const paths = new Set([
    ...changesSince('HEAD').map((c) => c.path),
    ...task,
    '.env.test.local',
    'apps/admin/.env',
    'apps/admin/.env.local',
    'apps/admin/.env.development',
    'apps/admin/.env.development.local',
    'node_modules/.modules.yaml',
  ])
  for (const path of [...paths].sort()) {
    if (guides.test(path)) {
      continue
    }
    const hash = !existsSync(path)
      ? 'deleted'
      : statSync(path).isFile()
        ? digest(readFileSync(path))
        : null
    if (!hash) {
      return null
    }
    if (
      task.has(path) &&
      (uiScenarios(path) ||
        (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) && !path.endsWith('.setup.spec.ts')))
    ) {
      files[path] = hash
    } else {
      context.update(JSON.stringify([path, hash]))
    }
  }
  return { shared: context.digest('hex'), files }
}
type Snapshot = ReturnType<typeof snapshot>

export function environment() {
  return {
    e2e: process.env.E2E_BASE_URL || process.env.VERLUMA_AI_E2E_API_ORIGIN ? 'external' : 'mock',
    unit: Object.values(readTestEnv(process.cwd())).some(Boolean) ? 'configured' : 'default',
  }
}

export type Receipt = {
  task: string
  workspace: string
  paths: string[]
  base?: string
  scripts: boolean
  snapshot: Snapshot
  passed: string[]
  summary?: {
    status: string
    environment: ReturnType<typeof environment>
    executions: Awaited<ReturnType<typeof runCheck>>[]
    pendingSteps: number
    suites: ReturnType<typeof readSuites>
    e2e: ReturnType<typeof caseSummary> | null
    collectionMs?: number
    coverageComplete: boolean
  }
}
export function startTask(changes: Change[], scripts: boolean, base?: string): Receipt {
  return {
    task: randomUUID(),
    workspace,
    paths: changes.map((c) => c.path),
    scripts,
    base,
    snapshot: null,
    passed: [],
  }
}

export function loadTask(id: string): Receipt {
  if (!identity.test(id)) {
    throw new Error('请使用 verify 输出的任务标识')
  }
  const data = JSON.parse(readFileSync(join(directory, id + '.json'), 'utf8'))
  const { receipt, checksum } = data
  if (
    digest(JSON.stringify(receipt)) !== checksum ||
    receipt.workspace !== workspace ||
    receipt.task !== id ||
    !Array.isArray(receipt.paths) ||
    !Array.isArray(receipt.passed)
  ) {
    throw new Error('复跑记录损坏或属于其他工作树')
  }
  return receipt
}

export function saveTask(receipt: Receipt) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dest = join(directory, receipt.task + '.json')
  const temp = dest + '.tmp'
  writeFileSync(temp, JSON.stringify({ receipt, checksum: digest(JSON.stringify(receipt)) }), {
    mode: 0o600,
    flag: 'wx',
  })
  renameSync(temp, dest)
  const recent = readdirSync(directory)
    .filter((file) => file.endsWith('.json') && identity.test(file.slice(0, -5)))
    .map((file) => join(directory, file))
    .map((file) => ({ file, time: statSync(file).mtimeMs }))
    .sort((a, b) => b.time - a.time)
  for (const { file } of recent.slice(20)) {
    rmSync(file, { force: true })
  }
}

// 仅纳入已核对使用固定输入、无外部服务和环境开关的纯逻辑套件。新增用例须复核。
const pureApi = /^apps\/api\/src\/features\/(?:dicts|params|notices|dashboard)\/logic\.test\.ts$/

export function validResults(previous: Receipt | undefined, now: Snapshot, targets: Target[]) {
  const before = previous?.snapshot
  const passed = new Set(previous?.passed)
  if (!now || !before || now.shared !== before.shared) {
    passed.clear()
  }
  const changed = new Set(
    [...Object.keys(before?.files ?? {}), ...Object.keys(now?.files ?? {})].filter(
      (path) => before?.files[path] !== now?.files[path],
    ),
  )
  const invalid = targets.filter((t) => changed.has(t.path))
  // 文件摘要仅在有明确边界时拆分。映射缺失、共享辅助代码变化时不沿用其它成功项。
  if ([...changed].some((path) => !invalid.some((t) => t.path === path))) {
    passed.clear()
  }
  const env = environment()
  return {
    file: (file: string) =>
      passed.has(file) &&
      !invalid.some((t) => t.file === file || t.file === '*') &&
      (file.includes('.browser.test.') ||
        pureApi.test(file) ||
        (env.unit === 'default' &&
          !/^(?:apps\/api\/|libs\/(?:authz|db|excelize|csv)\/)/.test(file))),
    test: (test: Case) =>
      env.e2e === 'mock' && passed.has(test.id) && !invalid.some((rule) => matchesCase(test, rule)),
  }
}
