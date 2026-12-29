import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { expect, it, onTestFinished } from 'vitest'

import { checkCrud, checkFilter, checkNotice } from '../dev/agent-exam-assertions.mjs'
import { gradeBusiness } from '../dev/agent-exams.ts'
import { plan } from '../verify/verify.ts'

function run(...args) {
  return spawnSync(process.execPath, ['scripts/dev/agent-eval.ts', '--json', ...args], {
    encoding: 'utf8',
  })
}

it('只发公开题面，拒绝未知验收，工程选测覆盖独立断言与示例编译', () => {
  const task = JSON.parse(run('--task', 'filter', '--prompt').stdout)
  expect(Object.keys(task)).toEqual(['id', 'prompt', 'surface'])
  expect(task.surface).toContain('twoFactorEnabled')
  expect(run('--task', 'scope', '--accept', '.').status).toBe(1)
  const changes = ['agent-exam-ui.mjs', 'agent-check.ts'].map((file) => ({
    path: 'scripts/dev/' + file,
    status: 'M',
  }))
  expect(plan(changes, []).steps.flat()).toEqual(
    expect.arrayContaining([
      'agent:check',
      'scripts/template/agent-exams.test.mjs',
      'scripts/template/agent-check.test.mjs',
    ]),
  )
})

it('缺少运行环境保留未完成证据，不能把空结果或重复断言算作通过', () => {
  const result = run('--task', 'notice-push', '--accept', 'missing-exam-project')
  expect(result.status).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: 'incomplete',
    checks: [{ reason: '未完成' }, { reason: '未完成' }],
  })
  expect(() => gradeBusiness('notice-push', [])).toThrow(/断言清单/)
  const same = { id: 'push', reason: null }
  expect(() => gradeBusiness('notice-push', [same, same])).toThrow(/断言清单/)
})

it('走真实公告路由和独立提交，配对分开统计工程结果与业务回归，拒绝遗漏或矛盾的回执', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verluma-exam-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const artifact = join(dir, 'verify.json')
  const before = join(dir, 'before.json')
  const after = join(dir, 'after.json')
  writeFileSync(
    artifact,
    JSON.stringify({
      changes: [{ path: 'apps/api/src/features/notices/service.ts', status: 'M' }],
      status: 'passed',
      completed: 1,
      steps: [['test']],
      executions: [{ exitCode: 0, signal: null, durationMs: 10 }],
      unitResults: {
        files: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        failedFiles: [],
        skippedFiles: [],
      },
    }),
  )
  const args = ['--task', 'notice-push', '--variant', 'v1', '--artifact', artifact]
  const accepted = run(...args, '--accept', '.')
  expect(accepted).toMatchObject({ status: 0 })
  const receipt = JSON.parse(accepted.stdout)
  expect(receipt).toMatchObject({
    verification: 'passed',
    business: { status: 'passed', checks: [{ id: 'noHub' }, { id: 'push' }] },
  })
  const row = {
    task: 'notice-push',
    attempts: 1,
    tokens: null,
    interventions: 0,
    passed: true,
    misses: [],
    evidence: '行为验收',
    receipt,
  }
  const save = (file, sample) => writeFileSync(file, JSON.stringify([sample]))
  save(before, row)
  const business = gradeBusiness(row.task, [
    { id: 'noHub', reason: null },
    { id: 'push', reason: '断言不符' },
  ])
  const failed = {
    ...row,
    passed: false,
    misses: ['推送时旧计数'],
    receipt: { ...receipt, business },
  }
  save(after, failed)
  const compare = () => run('--report', after, '--baseline', before)
  expect(JSON.parse(compare().stdout)).toMatchObject({
    engineering: { runs: 1, passRate: 1 },
    business: {
      runs: 1,
      passRate: 0,
      featurePassRate: 0,
      constraintPassRate: 1,
      failures: [{ id: 'push' }],
    },
    comparison: {
      regressed: 1,
      businessRegressions: [{ task: row.task, variant: 'v1', id: 'push' }],
    },
  })
  for (const invalid of [
    business,
    undefined,
    { ...business, status: 'passed' },
    { ...business, checks: business.checks.slice(1) },
    { ...receipt.business, examSha256: 'other' },
  ]) {
    save(after, { ...row, receipt: { ...receipt, business: invalid } })
    expect(run('--report', after).status).toBe(1)
  }
  save(after, { ...row, receipt: JSON.parse(run(...args).stdout) })
  expect(JSON.parse(run('--report', after).stdout).business).toMatchObject({
    runs: 0,
    manualRuns: 1,
    passRate: null,
  })
  expect(compare().stderr).toMatch(/不能直接比较/)
})

// 只在测试内提供最小行为对照，验证同一套评分断言能区分正确响应和局部故障。
const verify = (_id, fn) => fn()

it('商品题拒绝重复写入、越权审计和分页重复', async () => {
  function exercise(fault) {
    const products = []
    const audit = []
    const writer = {
      async create(input) {
        if (products.some((p) => p.code === input.code) && fault !== 'duplicate') {
          throw Object.assign(new Error(), { code: 'UNIQUE_VIOLATION', status: 409 })
        }
        const item = { ...input, id: String(products.length + 1) }
        products.push(item)
        audit.push({ resource_id: item.id })
        return item
      },
      async update(input) {
        Object.assign(
          products.find((p) => p.id === input.id),
          input,
        )
      },
    }
    const deny = async () => {
      if (fault === 'audit') {
        audit.push({})
      }
      throw Object.assign(new Error(), { code: 'FORBIDDEN', status: 403 })
    }
    const reader = {
      list: ({ page }) => ({
        items: [products[fault === 'page' ? 0 : page - 1]],
        pagination: { total: products.length },
      }),
      create: deny,
      update: deny,
    }
    return checkCrud(writer, reader, () => structuredClone({ products, audit }), verify)
  }
  await exercise()
  await expect(exercise('duplicate')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  await expect(exercise('page')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  await expect(exercise('audit')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
})

it('筛选题能识别忽略 false、旧筛选丢失和总数越界', async () => {
  function exercise(fault) {
    const ids = ['exam_a', 'exam_b', 'exam_c', 'other']
    const list =
      (self) =>
      ({ twoFactorEnabled, status, keyword, page, pageSize }) => {
        const rows = ids.filter(
          (id, i) =>
            (!status || i !== 2) &&
            (!keyword || fault === 'keyword' || id.includes(keyword)) &&
            (twoFactorEnabled === undefined ||
              (fault === 'false' && !twoFactorEnabled) ||
              twoFactorEnabled === (i % 2 === 0)),
        )
        const visible = self ? rows.filter((id) => id === 'exam_b') : rows
        return {
          items: visible.slice((page - 1) * pageSize, page * pageSize).map((id) => ({ id })),
          pagination: { total: fault === 'total' ? rows.length : visible.length },
        }
      }
    return checkFilter(list(false), list(true), ids, verify)
  }
  await exercise()
  await expect(exercise('false')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  await expect(exercise('keyword')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  await expect(exercise('total')).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
})

it('推送时读到旧值即使稍后恢复也失败，没有推送服务仍检查撤回', async () => {
  function exercise(push) {
    let unread = 0
    const received = push ? [] : undefined
    const deliver = (id) => {
      received?.push(['notice.published', id, unread])
      unread++
    }
    const notices = {
      create: ({ publishNow }) => {
        if (publishNow) {
          deliver('direct')
        }
        return { id: publishNow ? 'direct' : 'draft' }
      },
      getById: () => ({ version: 'a'.repeat(64) }),
      async publish({ id }) {
        if (unread === 2) {
          throw Object.assign(new Error(), { code: 'STATE_TRANSITION_CONFLICT', status: 409 })
        }
        deliver(id)
      },
      revoke: () => {},
    }
    return checkNotice(notices, () => unread, received, verify)
  }
  await expect(exercise(true)).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  await expect(exercise(false)).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
})
