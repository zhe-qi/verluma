import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'

import { Option, Schema } from 'effect'

import { readDomainIndex } from '@verluma/registry-plugin'

import { businessSchema, gradeBusiness, runBusiness } from './agent-exams.ts'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const taskDigest = (task: unknown, business?: typeof businessSchema.Type) =>
  digest(JSON.stringify(business ? [task, business.examSha256] : task))
const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const execution = Schema.Literals(['passed', 'failed'])
const receiptSchema = Schema.Struct({
  task: Schema.NonEmptyString,
  variant: Schema.NonEmptyString,
  environment: Schema.Struct({
    head: Schema.NullOr(Schema.NonEmptyString),
    upstream: Schema.NullOr(sha),
    node: Schema.NonEmptyString,
    lock: sha,
    domains: Schema.NonEmptyArray(Schema.NonEmptyString),
    taskDigest: sha,
  }),
  business: Schema.optional(businessSchema),
  reportSha256: sha,
  checks: Schema.Int.check(Schema.isGreaterThan(0)),
  durationMs: count,
  execution,
  missingScope: Schema.Array(Schema.NonEmptyString),
  verification: Schema.Literals(['passed', 'failed', 'incomplete']),
})
const validReceipt = Schema.is(receiptSchema)
const readVerification = Schema.decodeUnknownOption(
  Schema.Struct({
    status: execution,
    changes: Schema.NonEmptyArray(
      Schema.Struct({ path: Schema.NonEmptyString, status: Schema.Literals(['A', 'M', 'D']) }),
    ),
    steps: Schema.NonEmptyArray(Schema.NonEmptyArray(Schema.NonEmptyString)),
    executions: Schema.NonEmptyArray(
      Schema.Struct({
        exitCode: Schema.NullOr(Schema.Int),
        signal: Schema.NullOr(Schema.String),
        durationMs: count,
      }),
    ),
    completed: count,
    unitResults: Schema.NullOr(
      Schema.Struct({
        files: count,
        passed: count,
        failed: count,
        skipped: count,
        todo: Schema.optional(count),
        todoFiles: Schema.optional(Schema.Array(Schema.String)),
        skippedFiles: Schema.Array(Schema.String),
        failedFiles: Schema.Array(Schema.String),
      }),
    ),
  }),
)

// 只读显式提供的验证报告。不执行报告中的命令，也不跟随其中的文件名。
export async function captureEvidence(
  task: { id: string; scope: string[] },
  variant: string,
  file: string,
  candidate?: string,
) {
  const bytes = readFileSync(file)
  const decoded = readVerification(JSON.parse(bytes.toString('utf8')))
  if (Option.isNone(decoded)) {
    throw new Error('请提供实际执行产生且 changes 非空的 verify --json 报告')
  }
  const { steps, executions, changes, completed, status, unitResults: units } = decoded.value
  const failed = executions.findIndex((run) => run.exitCode !== 0 || run.signal !== null)
  if (
    executions.length > steps.length ||
    (status === 'passed'
      ? failed !== -1 || completed !== steps.length || completed !== executions.length
      : failed !== completed || failed !== executions.length - 1)
  ) {
    throw new Error('报告的退出状态与实际执行步骤不一致')
  }
  const unitStep = steps.findIndex(([name]) => name === 'test' || name === 'test:scope')
  const ranUnits = unitStep >= 0 && unitStep < executions.length
  // 加载失败可能没有失败断言，仍须核对失败文件与对应子进程的退出状态。
  if (units && (!ranUnits || ((units.failed || units.failedFiles.length) && failed !== unitStep))) {
    throw new Error('单测摘要与实际执行步骤不一致')
  }
  // 路径仅来自报告，不读取或执行其中的文件。删除、非规范路径不能证明任务有相关改动。
  const missingScope = task.scope.filter(
    (pattern) =>
      !changes.some(
        ({ path, status }) =>
          status !== 'D' && posix.normalize(path) === path && posix.matchesGlob(path, pattern),
      ),
  )
  const uiTests = steps.some(
    ([cmd, target, name]) =>
      cmd === '--filter' &&
      target === '@verluma/admin' &&
      (name === 'test:browser' || name === 'test:e2e'),
  )
  const complete =
    status === 'passed' &&
    !missingScope.length &&
    (ranUnits
      ? !!units &&
        units.files > 0 &&
        units.passed > 0 &&
        !units.skipped &&
        !units.todo &&
        !units.todoFiles?.length &&
        !units.skippedFiles.length
      : uiTests)
  const root = resolve(candidate ?? process.cwd())
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' })
  const head = git.status === 0 ? git.stdout.trim() : null
  const lock = join(root, 'verluma.lock')
  const upstream = existsSync(lock) ? digest(readFileSync(lock)) : null
  if (!head && !upstream) {
    throw new Error('需要 Git 基线或派生工程的 verluma.lock 才能固定验收条件')
  }
  const business = candidate ? runBusiness(task.id, root) : undefined
  const environment = {
    head,
    upstream,
    node: process.version,
    lock: digest(readFileSync(join(root, 'pnpm-lock.yaml'))),
    domains: (await readDomainIndex(root)).map((domain) => domain.domain).sort(),
    taskDigest: taskDigest(task, business),
  }
  const receipt = {
    task: task.id,
    variant: variant.trim(),
    environment,
    business,
    reportSha256: digest(bytes),
    checks: executions.length,
    durationMs: executions.reduce((ms, run) => ms + run.durationMs, 0),
    execution: status,
    missingScope,
    verification: status === 'failed' ? 'failed' : complete ? 'passed' : 'incomplete',
  }
  if (!validReceipt(receipt)) {
    throw new Error('无法固定当前工程的验收条件')
  }
  return receipt
}

type Evidence = typeof receiptSchema.Type
interface Sample {
  task: string
  passed: boolean
  attempts: number
  interventions: number
  receipt?: unknown
}

export function requireReceipt(row: Sample, task?: { id: string; scope: string[] }) {
  const r = row.receipt
  if (!validReceipt(r)) {
    throw new Error('缺少含执行状态和任务范围的有效验收记录，请用当前版本重新生成')
  }
  if (
    r.task !== row.task ||
    (task && r.environment.taskDigest !== taskDigest(task, r.business)) ||
    (r.business &&
      (r.business.task !== row.task ||
        !isDeepStrictEqual(gradeBusiness(row.task, r.business.checks), r.business) ||
        (row.passed && r.business.status !== 'passed'))) ||
    !r.variant.trim() ||
    !(r.environment.head || r.environment.upstream) ||
    (r.execution === 'failed') !== (r.verification === 'failed') ||
    (r.verification === 'passed' && r.missingScope.length > 0) ||
    (row.passed && r.verification !== 'passed')
  ) {
    throw new Error('样本缺少有效验收记录或通过状态与验证结果冲突')
  }
  return r
}

function paired(rows: Sample[]) {
  const indexed = new Map<string, Sample & { receipt: Evidence }>()
  for (const row of rows) {
    const r = requireReceipt(row)
    const key = JSON.stringify([row.task, r.variant])
    if (indexed.has(key)) {
      throw new Error('同一任务和变体只能出现一次，重复测量请使用不同变体编号')
    }
    indexed.set(key, { ...row, receipt: r })
  }
  return indexed
}

export function compareRuns(baseline: Sample[], candidates: Sample[]) {
  const before = paired(baseline)
  const after = paired(candidates)
  if (before.size !== after.size) {
    throw new Error('两份报告的任务和变体未配对')
  }
  const changes = [...after].map(([key, current]) => {
    const previous = before.get(key)
    if (!previous) {
      throw new Error('两份报告的任务和变体未配对')
    }
    if (
      !!previous.receipt.business !== !!current.receipt.business ||
      !isDeepStrictEqual(previous.receipt.environment, current.receipt.environment)
    ) {
      throw new Error('基线、依赖、领域或任务验收条件不同，不能直接比较')
    }
    return {
      task: current.task,
      variant: current.receipt.variant,
      before: previous.passed,
      after: current.passed,
      business: current.receipt.business?.checks.map(({ id, reason }, i) => ({
        id,
        before: previous.receipt.business?.checks[i]?.reason,
        after: reason,
      })),
      checksDelta: current.receipt.checks - previous.receipt.checks,
      durationDeltaMs: current.receipt.durationMs - previous.receipt.durationMs,
      attemptsDelta: current.attempts - previous.attempts,
      interventionsDelta: current.interventions - previous.interventions,
    }
  })
  return {
    pairs: changes.length,
    businessRegressions: changes.flatMap((c) =>
      (c.business ?? [])
        .filter(
          (check) => check.before === null && check.after !== null && check.after !== '未完成',
        )
        .map((check) => ({ task: c.task, variant: c.variant, id: check.id })),
    ),
    improved: changes.filter((c) => !c.before && c.after).length,
    regressed: changes.filter((c) => c.before && !c.after).length,
    changes,
  }
}
