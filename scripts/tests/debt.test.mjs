import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it, onTestFinished } from 'vitest'

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'verluma-debt-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const write = (path, source) => writeFile(join(cwd, path), source)
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const commit = () =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    )
  const verify = (...args) =>
    execFileSync(
      process.execPath,
      [resolve(import.meta.dirname, '../verify/verify.ts'), '--plan', ...args],
      {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    )
  const plan = (...args) => JSON.parse(verify('--json', ...args))
  const roots = [
    'libs/db/src/schema',
    'apps/api/src/http/plugins',
    'libs/contract/src/domains',
    'apps/api/src/features',
  ]
  await Promise.all(roots.map((path) => mkdir(join(cwd, path), { recursive: true })))
  await write(
    'libs/contract/src/scopes.ts',
    'export const SCOPE_DEFINITIONS = { admin: {} } as const',
  )
  return { cwd, write, git, commit, plan, verify }
}

it('按实际注释逐条比较，行号漂移、文档示例和其他文件的改动不产生新增豁免', async () => {
  const { write, git, commit, plan, verify } = await fixture()
  const path = '中文 example.tsx'
  const old = '// oxlint-disable-next-line no-await-in-loop\nrun()\n'
  const next =
    '// oxlint-disable-next-line no-await-in-loop, verluma/no-empty-catch -- 逐页处理\nrun()\n'
  git('init', '-q')
  await write(path, old + '// @ts-ignore 旧接口\nread()\n/* eslint-disable no-console */')
  git('add', '.')
  commit()
  await write('outside.js', '// @ts-nocheck')
  await write(
    path,
    [
      'const text = "// @ts-nocheck"',
      'const template = `示例🌙\n// @ts-ignore\n/* eslint-disable */`',
      'const el = <span>// @ts-ignore</span>',
      '// 示例 oxlint-disable-next-line no-console',
      next + old + '// @ts-ignore\nread()',
      '/* eslint-disable no-console -- 诊断 */',
      '// @ts-expect-error: 生产代码',
      'call()',
    ].join('\r\n'),
  )
  const report = plan(path)
  expect(report).toMatchObject({
    status: 'planned',
    completed: 0,
    executions: [],
    steps: [['lint', path]],
    debt: {
      base: 'HEAD',
      existing: 1,
      existingWithoutReason: 1,
      removed: [],
      negativeTests: [],
      skipped: [],
      added: [
        {
          path,
          line: 7,
          directive: 'oxlint-disable-next-line',
          rule: 'no-await-in-loop',
          hasReason: true,
        },
        { path, line: 7, rule: 'verluma/no-empty-catch', hasReason: true },
        { path, line: 14, directive: '@ts-expect-error', hasReason: true },
      ],
      reasonLost: [{ path, directive: '@ts-ignore', line: 11 }],
      reasonAdded: [{ path, directive: 'eslint-disable', rule: 'no-console', line: 13 }],
    },
  })
  expect(JSON.stringify(report.debt)).not.toMatch(/逐页处理|生产代码|outside/)
  expect(verify(path)).toContain(path + ':11')
})

it('按指定基线比较最终版本，区分负向测试、无理由新增、移除和目录迁移', async () => {
  const { cwd, write, git, commit, plan } = await fixture()
  git('init', '-q')
  await write('removed.ts', 'run() // eslint-disable-line no-console')
  await write('move.ts', '// @ts-ignore\nread()')
  git('add', '.')
  expect(plan('--changed').debt.added).toHaveLength(2)
  commit()
  await rm(join(cwd, 'removed.ts'))
  git('add', '-u')
  commit()
  await mkdir(join(cwd, 'moved'))
  await rename(join(cwd, 'move.ts'), join(cwd, 'moved/move.ts'))
  expect(plan('moved/move.ts').debt).toMatchObject({ existing: 1, added: [], removed: [] })
  await write('negative.test.ts', '// @ts-nocheck')
  git('add', 'negative.test.ts')
  await write(
    'negative.test.ts',
    '// @ts-expect-error: 不接受字符串\nfn("1")\n// @ts-expect-error\nfn(0)',
  )
  await write('extra.mjs', '/* oxlint-disable */\nrun()')
  await write('broken.ts', '// @ts-ignore\nconst {')
  const { debt } = plan('--changed', '--base', 'HEAD~1')
  expect(debt).toMatchObject({
    base: 'HEAD~1',
    existing: 1,
    added: [
      { path: 'extra.mjs', directive: 'oxlint-disable', rule: '*', hasReason: false },
      { path: 'negative.test.ts', line: 3, directive: '@ts-expect-error', hasReason: false },
    ],
    negativeTests: [{ path: 'negative.test.ts', line: 1, hasReason: true }],
    removed: [{ path: 'removed.ts', line: 1, directive: 'eslint-disable-line' }],
    skipped: [{ path: 'broken.ts' }],
  })
})

it('派生工程没有 Git 时保留显式文件计划，有基线时不跟随符号链接', async () => {
  const { cwd, write, git, plan } = await fixture()
  await write('demo.ts', '// @ts-nocheck')
  expect(plan('demo.ts')).toMatchObject({ status: 'planned', debt: { base: null, added: [] } })
  git('init', '-q')
  await symlink(join(cwd, 'demo.ts'), join(cwd, 'link.ts'))
  expect(plan('link.ts').debt).toMatchObject({ added: [], skipped: [{ path: 'link.ts' }] })
})

it('同一条注释按规则对照，识别格式化豁免，测试中的忽略指令仍需复核', async () => {
  const { write, git, commit, plan } = await fixture()
  const path = 'sample.spec.ts'
  git('init', '-q')
  await write(path, '/* eslint-disable no-console, eqeqeq -- 旧说明 */')
  git('add', '.')
  commit()
  await write(
    path,
    [
      '/* eslint-disable no-var, no-console -- 新说明 */',
      '// @ts-ignore：兼容旧版',
      'call()',
      '// oxfmt-ignore',
      'const data = [1, 2]',
      '/* eslint-enable */',
    ].join('\n'),
  )
  expect(plan(path, path).debt).toMatchObject({
    existing: 1,
    added: [
      { rule: 'no-var', hasReason: true },
      { directive: '@ts-ignore', hasReason: true },
      { directive: 'oxfmt-ignore', hasReason: false },
    ],
    removed: [{ rule: 'eqeqeq' }],
    negativeTests: [],
  })
})
