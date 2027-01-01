import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'

import type { Change } from './changes.ts'
import {
  caseSummary,
  collectCases,
  readCases,
  reporter,
  writeTestList,
  type Case,
} from './playwright.ts'
import { environment, saveTask, snapshot, startTask, validResults, type Receipt } from './resume.ts'
import { readSuites, readUnitSummary, runCheck } from './verify-report.ts'
import type { plan } from './verify.ts'

type Plan = ReturnType<typeof plan>
type Summary = ReturnType<typeof readUnitSummary>

function scriptProject(file: string) {
  // verify-database 是投放至派生工程 libs/db 执行的输入，不能在原目录解析。
  writeFileSync(
    file,
    JSON.stringify({
      extends: resolve('tsconfig.base.json'),
      compilerOptions: {
        allowJs: true,
        checkJs: false,
        typeRoots: [resolve('node_modules/@types')],
      },
      include: [resolve('scripts/**/*.ts')],
      exclude: [resolve('scripts/template/verify-database.ts')],
    }),
  )
}

// 对整层命令先重新发现当前文件，不能把上次报告当作本次完整清单。
function discoverUnits(step: string[], diff: string): string[] {
  if (step[0] === 'test:scope') {
    const args = step.map((arg) => (arg === '<changes>' ? diff : arg))
    return JSON.parse(execFileSync('pnpm', [...args, '--plan'], { encoding: 'utf8' })).files
  }
  const listed: { file: string }[] = JSON.parse(
    execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly', '--json'], { encoding: 'utf8' }),
  )
  return listed.map(({ file }) => relative(process.cwd(), file).replaceAll('\\', '/'))
}

export function narrowSteps(
  steps: string[][],
  valid: ReturnType<typeof validResults>,
  reused: string[],
  discover?: (step: string[]) => string[],
) {
  return steps.flatMap((step) => {
    if (discover && (step[0] === 'test:scope' || (step[0] === 'test' && step.length === 1))) {
      const current = discover(step)
      if (!current.some(valid.file)) {
        return [step]
      }
      step = ['test', ...current]
    }
    const browser = step[2] === 'test:browser'
    const offset = browser ? 3 : 1
    if ((!browser && step[0] !== 'test') || step.length === offset) {
      return [step]
    }
    const files = step.slice(offset).filter((file) => {
      const key = browser ? 'apps/admin/' + file : file
      if (!valid.file(key)) {
        return true
      }
      reused.push(key)
      return false
    })
    return files.length ? [[...step.slice(0, offset), ...files]] : []
  })
}

export const wideLimit = 10
export function workload(result: Plan, count: number | null) {
  const wide = [...result.wide]
  if ((count ?? result.e2e.length) > wideLimit) {
    const paths = result.targets.filter((t) => t.layer === 'e2e' && !t.deferred).map((t) => t.path)
    wide.push({
      layer: 'e2e',
      paths: [...new Set(paths)],
      reason: '页面用例超过 ' + wideLimit + ' 条',
    })
  }
  return wide
}

export async function verifySteps(
  result: Plan,
  changes: Change[],
  inputs: Change[],
  options: {
    planned: boolean
    collect: boolean
    allowWide: boolean
    json: boolean
    previous?: Receipt
    scripts: boolean
    base?: string
  },
) {
  const { planned, previous, json } = options
  const receipt = startTask(changes, options.scripts, options.base)
  const report = {
    status: planned ? 'planned' : 'passed',
    completed: 0,
    steps: result.steps,
    executions: [] as Awaited<ReturnType<typeof runCheck>>[],
    failedStep: null as number | null,
    unitResults: null as Summary,
    browserResults: null as Summary,
    e2eResults: null as ReturnType<typeof caseSummary> | null,
    suites: [] as ReturnType<typeof readSuites>,
    reused: [] as string[],
    environment: environment(),
    task: null as string | null,
    rerun: null as string[] | null,
    collection: null as {
      durationMs: number
      business: number
      setup: number
      selected: Pick<Case, 'id' | 'file' | 'line'>[]
    } | null,
    estimate: { businessMs: null as number | null, basis: '暂无同任务完整业务耗时样本' },
    wide: workload(result, null),
    pending: [] as string[][],
    coverageComplete: false,
  }
  if (planned && !options.collect && !previous) {
    return report
  }
  const dir = mkdtempSync(join(tmpdir(), 'verluma-verify-'))
  try {
    const track = result.steps.some(
      (s) =>
        s[0] === 'test' || s[0] === 'test:scope' || s[2] === 'test:browser' || s[2] === 'test:e2e',
    )
    if (track && (!planned || previous)) {
      receipt.snapshot = snapshot(changes)
    }
    const diff = join(dir, 'changes')
    writeFileSync(diff, inputs.map((c) => c.status + '\0' + c.path + '\0').join(''))
    const valid = validResults(previous, receipt.snapshot, result.targets)
    if (previous) {
      report.steps = narrowSteps(
        report.steps,
        valid,
        report.reused,
        previous.passed.some(valid.file) ? (step) => discoverUnits(step, diff) : undefined,
      )
    }
    const scripts = join(dir, 'tsconfig.json')
    const list = join(dir, 'tests.txt')
    let expected: Case[] = []
    if (
      result.e2e.length &&
      (options.collect || !planned) &&
      (planned || options.allowWide || !result.wide.length)
    ) {
      const { setup, cases, durationMs } = await collectCases(dir, result.e2e)
      const pending = cases.filter((test) => {
        if (
          test.tags.includes('@reader-catalog') &&
          result.notApplicable.includes('@reader-catalog')
        ) {
          return false
        }
        if (!valid.test(test)) {
          return true
        }
        report.reused.push(test.id)
        return false
      })
      expected = [...setup, ...pending]
      report.collection = {
        durationMs,
        business: pending.length,
        setup: pending.length ? setup.length : 0,
        selected: pending.map(({ id, file, line }) => ({ id, file, line })),
      }
      const prior = previous?.summary
      if (pending.length && prior?.environment.e2e === report.environment.e2e) {
        const durations = new Map(
          prior.e2e?.targets.filter((t) => t.status === 'passed').map((t) => [t.id, t.durationMs]),
        )
        if (pending.every((t) => durations.has(t.id))) {
          report.estimate = {
            businessMs: pending.reduce((sum, t) => sum + durations.get(t.id)!, 0),
            basis: '同任务上次通过的业务用例，不含启动和登录',
          }
        }
      }
      report.wide = workload(result, pending.length)
      if (!pending.length) {
        report.steps = report.steps.filter((step) => step[2] !== 'test:e2e')
      } else if (
        pending.length !== cases.length ||
        report.steps.some((step) => step.includes('<test-list>'))
      ) {
        writeTestList(list, expected)
        report.steps = report.steps.map((step) =>
          step[2] === 'test:e2e' ? [...step.slice(0, 3), '--test-list', '<test-list>'] : step,
        )
      }
    }
    if (planned) {
      return report
    }
    if (report.wide.length && !options.allowWide) {
      report.status = 'incomplete'
      result.notes.push(
        '尚未执行。请先用 pnpm verify <本任务路径> --plan --explain 复核，确需扩大再加 --allow-wide。',
      )
      return report
    }
    if (options.scripts) {
      scriptProject(scripts)
    }
    receipt.passed.push(...report.reused)
    for (const step of report.steps) {
      const args = step.map((arg) =>
        arg === '<changes>'
          ? diff
          : arg === '<scripts-project>'
            ? scripts
            : arg === '<test-list>'
              ? list
              : arg,
      )
      const unit = step[0] === 'test' || step[0] === 'test:scope'
      const browser = step[2] === 'test:browser'
      const e2e = step[2] === 'test:e2e'
      const file = join(dir, browser ? 'browser.json' : 'unit.json')
      const env: Record<string, string> = {}
      if (step[0] === 'test:scope') {
        args.push('--report', file)
      } else if (browser || unit) {
        args.push('--reporter=default', '--reporter=json', '--outputFile.json=' + file)
      }
      if (step[0] === 'test') {
        args.push('--experimental.recordDependencies')
      }
      if (e2e) {
        args.push('--reporter=list,' + reporter, '--output', join(dir, 'playwright'))
        env.VERLUMA_VERIFY_LIST = join(dir, 'actual.json')
        env.VERLUMA_VERIFY_RESULTS = join(dir, 'results.jsonl')
      }
      // oxlint-disable-next-line no-await-in-loop -- 生成、静态门禁、单测与共用登录状态的页面验证须依次完成。
      const run = await runCheck(args, json, env)
      report.executions.push(run)
      let confirmed = true
      const passed: string[] = []
      try {
        if (browser || unit) {
          const summary = readUnitSummary(file)
          if (browser) {
            report.browserResults = summary
          } else {
            report.unitResults = summary
          }
          const required = browser
            ? step.slice(3).map((path) => 'apps/admin/' + path)
            : step[0] === 'test'
              ? step.slice(1)
              : result.units
          const suites = readSuites(file, required)
          report.suites.push(...suites)
          confirmed =
            !!summary?.passed &&
            !summary.failed &&
            suites.every(
              (s) =>
                s.status !== 'notRun' &&
                s.status !== 'failed' &&
                (!browser || s.status === 'passed'),
            )
          passed.push(...suites.filter((s) => s.status === 'passed').map((s) => s.file))
        }
        if (e2e) {
          const summary = readCases(dir, expected)
          report.e2eResults = summary
          confirmed = summary.complete
          if (summary.reusable) {
            passed.push(
              ...summary.targets
                .filter((t) => t.project !== 'setup' && t.status === 'passed')
                .map((t) => t.id),
            )
          }
        }
      } catch {
        if (e2e) {
          report.e2eResults = caseSummary(expected, [])
        }
        confirmed = false
        result.notes.push('测试报告缺失或损坏，不能确认实际覆盖')
      }
      if (!json) {
        console.log('步骤 ' + (report.completed + 1) + ' 用时 ' + run.durationMs + ' ms')
      }
      // 全部声明通过但命令异常退出（如全局清理失败）时，不能复用该步骤。
      if (!confirmed || (run.exitCode === 0 && !run.signal)) {
        receipt.passed.push(...passed)
      }
      if (run.exitCode !== 0 || run.signal || !confirmed) {
        report.status =
          run.signal || run.exitCode === 130 || run.exitCode === 143
            ? 'interrupted'
            : run.exitCode !== 0
              ? 'failed'
              : 'incomplete'
        report.failedStep = report.completed
        if (!confirmed) {
          result.notes.push('业务用例失败、缺失、中断或未执行，请核对结果后定向复跑')
        }
        break
      }
      report.completed++
    }
    if (result.unavailableTests.length && report.status === 'passed') {
      report.status = 'incomplete'
    }
    if (track && receipt.snapshot) {
      if (JSON.stringify(receipt.snapshot) !== JSON.stringify(snapshot(changes))) {
        receipt.passed = []
        result.notes.push('验证期间输入发生变化，结果已失效')
        if (report.status === 'passed') {
          report.status = 'incomplete'
        }
      }
    }
    report.coverageComplete =
      report.status === 'passed' &&
      !result.deferred.length &&
      !report.suites.some((s) => s.status !== 'passed')
    if (track && receipt.snapshot) {
      receipt.summary = {
        status: report.status,
        environment: report.environment,
        executions: report.executions,
        pendingSteps: report.steps.length - report.completed,
        suites: report.suites,
        e2e: report.e2eResults,
        collectionMs: report.collection?.durationMs,
        coverageComplete: report.coverageComplete,
      }
      saveTask(receipt)
      report.task = receipt.task
    }
    if (!report.coverageComplete && report.task) {
      report.rerun = ['pnpm', 'verify', '--resume', report.task]
    }
    return report
  } finally {
    if (!planned) {
      report.pending = report.steps.slice(report.completed)
    }
    rmSync(dir, { recursive: true, force: true })
  }
}
