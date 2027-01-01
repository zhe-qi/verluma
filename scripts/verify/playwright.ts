import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Scenario } from './selection.ts'
import { runCheck } from './verify-report.ts'

export type Case = {
  id: string
  file: string
  line: number
  project: string
  tags: string[]
  titles: string[]
}
type Event = { id: string; status: string; durationMs: number }
export const reporter = join(import.meta.dirname, 'playwright-reporter.mjs')

export function matchesCase(test: Case, rule: Scenario) {
  return (
    test.file === rule.file &&
    ((!rule.tags.length && !rule.lines.length) ||
      test.tags.some((tag) => rule.tags.includes(tag)) ||
      rule.lines.includes(test.line))
  )
}

export function chooseCases(list: Case[], scenarios: Scenario[]) {
  const setup = list.filter((t) => t.project === 'setup')
  const business = list.filter((t) => t.project !== 'setup')
  if (!setup.length) {
    throw new Error('未找到登录准备项目')
  }
  for (const rule of scenarios) {
    const tests = business.filter((t) => t.file === rule.file)
    if (!tests.length) {
      throw new Error('没有收集到业务用例 ' + rule.file)
    }
    for (const tag of rule.tags) {
      if (!tests.some((t) => t.tags.includes(tag))) {
        throw new Error('未注册的场景 ' + rule.file + ' ' + tag)
      }
    }
    for (const line of rule.lines) {
      if (!tests.some((t) => t.line === line)) {
        throw new Error('用例声明已变化 ' + rule.file + ':' + line)
      }
    }
  }
  const cases = business.filter((t) => scenarios.some((rule) => matchesCase(t, rule)))
  if (!cases.length) {
    throw new Error('没有选中业务用例')
  }
  return { setup, cases }
}

export async function collectCases(dir: string, scenarios: Scenario[]) {
  const file = join(dir, 'list.json')
  const run = await runCheck(
    [
      '--filter',
      '@verluma/admin',
      'test:e2e',
      ...scenarios.map((t) => t.file.slice('apps/admin/'.length)),
      '--list',
      '--reporter=' + reporter,
    ],
    true,
    { VERLUMA_VERIFY_LIST: file, VERLUMA_VERIFY_RESULTS: '' },
  )
  if (run.exitCode !== 0) {
    throw new Error('Playwright 收集失败，请核对配置和测试文件')
  }
  return {
    ...chooseCases(JSON.parse(readFileSync(file, 'utf8')), scenarios),
    durationMs: run.durationMs,
  }
}

export function writeTestList(path: string, tests: Case[]) {
  const lines = tests.map((test) => {
    if (
      !test.titles.length ||
      test.titles.some((title) => !title || /[›\r\n]/.test(title) || title.trim() !== title)
    ) {
      throw new Error('无法精确生成 Playwright 清单 ' + test.file + ':' + test.line)
    }
    return [
      '[' + test.project + ']',
      test.file.slice('apps/admin/e2e/'.length),
      ...test.titles,
    ].join(' › ')
  })
  writeFileSync(path, lines.join('\n'))
}

export function caseSummary(expected: Case[], events: Event[]) {
  const records = new Map(events.map((event) => [event.id, event]))
  const expectedIds = new Set(expected.map((t) => t.id))
  const valid = events.every(
    (event) =>
      expectedIds.has(event.id) &&
      ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'].includes(event.status) &&
      Number.isFinite(event.durationMs) &&
      event.durationMs >= 0,
  )
  if (!valid) {
    records.clear()
  }
  const targets = expected.map(({ id, file, line, project }) => {
    const event = records.get(id)
    return {
      id,
      file,
      line,
      project,
      status: event?.status ?? 'notRun',
      durationMs: event?.durationMs ?? 0,
    }
  })
  const business = targets.filter((t) => t.project !== 'setup')
  const setup = targets.filter((t) => t.project === 'setup')
  const reusable = valid && setup.length > 0 && setup.every((t) => t.status === 'passed')
  const count = (status: string) => business.filter((t) => t.status === status).length
  return {
    targets,
    setup: setup.length,
    setupPassed: setup.filter((t) => t.status === 'passed').length,
    business: business.length,
    passed: count('passed'),
    failed: count('failed') + count('timedOut'),
    skipped: count('skipped'),
    interrupted: count('interrupted'),
    notRun: count('notRun'),
    reusable,
    complete: reusable && business.length > 0 && business.every((t) => t.status === 'passed'),
  }
}

export function readCases(dir: string, expected: Case[]) {
  const events = readFileSync(join(dir, 'results.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return caseSummary(expected, events)
}
