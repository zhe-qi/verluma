import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'

import { Option, Schema } from 'effect'

import { readDomainIndex } from '@verluma/registry-plugin'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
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
  reportSha256: sha,
  checks: Schema.Int.check(Schema.isGreaterThan(0)),
  durationMs: count,
  verification: Schema.Literals(['passed', 'failed', 'incomplete']),
})
const validReceipt = Schema.is(receiptSchema)
const readVerification = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literals(['passed', 'failed']),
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
export async function captureEvidence(task: { id: string }, variant: string, file: string) {
  const bytes = readFileSync(file)
  const decoded = readVerification(JSON.parse(bytes.toString('utf8')))
  if (Option.isNone(decoded)) {
    throw new Error('请提供实际执行产生的 verify --json 报告，计划与空报告不能作为验收记录')
  }
  const { steps, executions, completed, status, unitResults: units } = decoded.value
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
  const complete =
    status === 'passed' &&
    (!ranUnits ||
      (!!units &&
        units.files > 0 &&
        units.passed > 0 &&
        !units.skipped &&
        !units.todo &&
        !units.todoFiles?.length &&
        !units.skippedFiles.length))
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })
  const head = git.status === 0 ? git.stdout.trim() : null
  const upstream = existsSync('verluma.lock') ? digest(readFileSync('verluma.lock')) : null
  if (!head && !upstream) {
    throw new Error('需要 Git 基线或派生工程的 verluma.lock 才能固定验收条件')
  }
  const environment = {
    head,
    upstream,
    node: process.version,
    lock: digest(readFileSync('pnpm-lock.yaml')),
    domains: (await readDomainIndex(process.cwd())).map((domain) => domain.domain).sort(),
    taskDigest: digest(JSON.stringify(task)),
  }
  const receipt = {
    task: task.id,
    variant: variant.trim(),
    environment,
    reportSha256: digest(bytes),
    checks: executions.length,
    durationMs: executions.reduce((ms, run) => ms + run.durationMs, 0),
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

export function requireReceipt(row: Sample) {
  const r = row.receipt
  if (
    !validReceipt(r) ||
    r.task !== row.task ||
    !r.variant.trim() ||
    !(r.environment.head || r.environment.upstream) ||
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
    if (!isDeepStrictEqual(previous.receipt.environment, current.receipt.environment)) {
      throw new Error('基线、依赖、领域或任务验收条件不同，不能直接比较')
    }
    return {
      task: current.task,
      variant: current.receipt.variant,
      before: previous.passed,
      after: current.passed,
      checksDelta: current.receipt.checks - previous.receipt.checks,
      durationDeltaMs: current.receipt.durationMs - previous.receipt.durationMs,
      attemptsDelta: current.attempts - previous.attempts,
      interventionsDelta: current.interventions - previous.interventions,
    }
  })
  return {
    pairs: changes.length,
    improved: changes.filter((c) => !c.before && c.after).length,
    regressed: changes.filter((c) => c.before && !c.after).length,
    changes,
  }
}
