import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

// module:imports
import { exportJobSourcesFor } from '../../apps/api/src/features/exports/logic.ts'
import { importJobSourcesFor } from '../../apps/api/src/features/imports/logic.ts'
// endmodule
import { evaluateNoticeTransition } from '../../apps/api/src/features/notices/logic.ts'
import {
  canConfirmResourceUpload,
  resourceUploadSourcesFor,
} from '../../apps/api/src/features/resources/logic.ts'
import {
  // module:imports
  ExportJobStatusSchema,
  ImportJobStatusSchema,
  // endmodule
  NoticeStatusSchema,
  ResourceUploadStatusSchema,
} from '../../libs/contract/src/enums.ts'
import { readTransitions, transitionMarkdown } from '../context/state-transitions.ts'

const root = resolve(import.meta.dirname, '../..')
const cli = join(root, 'scripts/context/context.ts')
const render = (cwd, ...args) =>
  execFileSync(process.execPath, [cli, '--transitions', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
const notices = { domain: 'notices', backend: 'apps/api/src/features/notices' }

it('文档、结构化上下文与真实判定函数逐对一致，含终态和自环拒绝', () => {
  const groups = JSON.parse(render(root, '--json'))
  const markdown = render(root)
  expect(markdown.trim()).toBe(transitionMarkdown(groups))
  const cases = [
    [
      'notices',
      NoticeStatusSchema.options,
      (from, to) => evaluateNoticeTransition(from, to).kind === 'allowed',
    ],
    [
      'resources',
      ResourceUploadStatusSchema.options,
      (from, to) => resourceUploadSourcesFor(to).includes(from),
    ],
    // module:imports
    [
      'imports',
      ImportJobStatusSchema.options,
      (from, to) => importJobSourcesFor(to).includes(from),
    ],
    [
      'exports',
      ExportJobStatusSchema.options,
      (from, to) => exportJobSourcesFor(to).includes(from),
    ],
    // endmodule
  ]
  for (const [domain, states, allows] of cases) {
    const group = groups.find((g) => g.domain === domain)
    expect(group.status).toBe('resolved')
    for (const { file, line, symbol } of [
      group.source,
      group.enumeration,
      ...group.writes.map((w) => w.repo),
    ]) {
      expect(readFileSync(join(root, file), 'utf8').split('\n')[line - 1]).toContain(symbol)
    }
    expect(group.rows.map((row) => row.from)).toEqual(states)
    for (const { from, allowed, denied } of group.rows) {
      expect(allowed.toSorted()).toEqual(states.filter((to) => allows(from, to)).toSorted())
      expect(denied).toEqual(states.filter((to) => !allows(from, to)))
      expect(markdown).toContain(
        `| ${from} | ${allowed.join('、') || '无（终态）'} | ${denied.join('、') || '无'} |`,
      )
    }
  }
  // module:imports
  expect(groups.find((g) => g.domain === 'imports').writes).toMatchObject([
    { repo: { symbol: 'claimImportJobAtomicRepo' }, from: ['pending'], to: 'running' },
  ])
  // endmodule
  const resources = groups.find((g) => g.domain === 'resources')
  expect(resources.writes[0].from).toEqual(
    ResourceUploadStatusSchema.options.filter(canConfirmResourceUpload),
  )
})

it('裁剪工程仅派生已安装领域，表变更同步投影，动态值、枚举和写入漂移降级', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-transitions-'))
  const logic = notices.backend + '/logic.ts'
  const repo = notices.backend + '/repo.ts'
  const enums = 'libs/contract/src/enums.ts'
  try {
    for (const dir of [
      'apps/api/src/http/plugins',
      'libs/db/src/schema',
      'libs/contract/src/domains/notices',
    ]) {
      mkdirSync(join(cwd, dir), { recursive: true })
    }
    for (const file of [
      logic,
      repo,
      enums,
      'libs/contract/src/scopes.ts',
      'libs/contract/src/domains/notices/schema.ts',
    ]) {
      mkdirSync(join(cwd, dirname(file)), { recursive: true })
      copyFileSync(join(root, file), join(cwd, file))
    }
    for (const file of [
      'libs/contract/src/domains/notices/admin.ts',
      notices.backend + '/router.ts',
    ]) {
      writeFileSync(join(cwd, file), "throw new Error('不得执行源码')\n")
    }
    const original = readFileSync(join(cwd, logic), 'utf8')
    const change = (replacement) =>
      writeFileSync(
        join(cwd, logic),
        "throw new Error('不得执行源码')\n" + original.replace('revoked: []', replacement),
      )
    change("revoked: ['draft']")
    const groups = JSON.parse(render(cwd, '--json'))
    expect(groups.map((g) => g.domain)).toEqual(['notices'])
    expect(groups[0].rows.at(-1).allowed).toEqual(['draft'])
    expect(render(cwd)).toContain('| revoked | draft |')
    change("revoked: ['missing']")
    expect(await readTransitions(notices, cwd)).toMatchObject({
      status: 'partial',
      reason: expect.stringContaining('未知的终点'),
    })
    expect(() => render(cwd)).toThrow(/Command failed/)
    change('revoked: getTargets()')
    expect(await readTransitions(notices, cwd)).toMatchObject({
      status: 'partial',
      reason: expect.stringContaining('字面量'),
    })
    writeFileSync(join(cwd, logic), original)
    const contract = readFileSync(join(root, enums), 'utf8')
    writeFileSync(
      join(cwd, enums),
      contract.replace("'published', 'revoked'", "'published', 'revoked', 'extra'"),
    )
    expect(await readTransitions(notices, cwd)).toMatchObject({
      status: 'partial',
      reason: expect.stringContaining('缺少状态 extra'),
    })
    writeFileSync(join(cwd, enums), contract)
    writeFileSync(
      join(cwd, repo),
      readFileSync(join(root, repo), 'utf8').replace(
        "includes('published')",
        "includes('revoked')",
      ),
    )
    expect(await readTransitions(notices, cwd)).toMatchObject({
      status: 'partial',
      rows: expect.any(Array),
      reason: expect.stringContaining('写入目标不一致'),
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

it('导入领取展开的任一分支可能覆盖状态时不推断 SQL 写入', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-import-transition-'))
  const backend = 'apps/api/src/features/imports'
  try {
    const enums = 'libs/contract/src/enums.ts'
    mkdirSync(join(cwd, dirname(enums)), { recursive: true })
    copyFileSync(join(root, enums), join(cwd, enums))
    mkdirSync(join(cwd, backend), { recursive: true })
    // 用静态夹具核对语法分析，不依赖安装导入中心。
    writeFileSync(
      join(cwd, backend, 'logic.ts'),
      `const IMPORT_JOB_TRANSITIONS = {
        pending: ['running', 'partial_failed', 'failed'],
        running: ['pending', 'succeeded', 'partial_failed', 'failed'],
        succeeded: [], partial_failed: [], failed: [],
      } as const`,
    )
    const repo = join(cwd, backend, 'repo.ts')
    writeFileSync(
      repo,
      `export const claimImportJobAtomicRepo = (stage) =>
        db.update(importJobs)
          .set({ status: 'running', ...(stage === 'preflight' ? { totalRows: 0 } : {}) })
          .where(and(inArray(importJobs.status, [...importJobSourcesFor('running')])))`,
    )
    expect(await readTransitions({ domain: 'imports', backend }, cwd)).toMatchObject({
      status: 'resolved',
      writes: [{ repo: { symbol: 'claimImportJobAtomicRepo' }, from: ['pending'], to: 'running' }],
    })
    writeFileSync(
      repo,
      readFileSync(repo, 'utf8').replace(
        "stage === 'preflight' ? { totalRows: 0 } : {}",
        "stage === 'preflight' ? { totalRows: 0 } : { status: 'failed' }",
      ),
    )
    expect(await readTransitions({ domain: 'imports', backend }, cwd)).toMatchObject({
      status: 'partial',
      reason: expect.stringContaining('无法唯一确定状态写入值'),
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
