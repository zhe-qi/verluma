import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { expect, it, onTestFinished } from 'vitest'

const moduleUrl = new URL('../verify/changes.ts', import.meta.url).href
const prefix = 'apps/admin/.tanstack/tmp/'
const uuid = prefix + 'edb08bb6-6ba4-456e-a5ec-66a65d4186ad'
const generated = prefix + 'b86acd54-92749ff7384c0fca0988acfcabea3dc1'

function fixture() {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'verluma-changes-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const write = (path, text = path) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
  const commit = (path = '.') => {
    git('add', path)
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'baseline',
    )
  }
  function run(name, input) {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { ${name} } from ${JSON.stringify(moduleUrl)}
      console.log(JSON.stringify(${name}(${JSON.stringify(input)})))`,
      ],
      { cwd, encoding: 'utf8' },
    )
    if (result.status) {
      throw new Error(result.stderr)
    }
    return { changes: JSON.parse(result.stdout), warning: result.stderr }
  }
  return {
    cwd,
    git,
    write,
    commit,
    changed: (base = 'HEAD') => run('changesSince', base).changes,
    explicit: (...files) => run('explicitChanges', files),
  }
}

it('只过滤未跟踪的 TanStack 已知临时文件，保留显式、未知、暂存和已跟踪文件', () => {
  const { git, write, changed, explicit, commit } = fixture()
  git('init', '-q')
  const unknown = [
    uuid + '.ts',
    generated + '0',
    prefix + 'other',
    prefix + 'nested/' + uuid.slice(prefix.length),
    'elsewhere/' + uuid,
  ]
  for (const path of [uuid, generated, ...unknown]) {
    write(path)
  }
  expect(changed()).toEqual(unknown.sort().map((path) => ({ path, status: 'A' })))
  expect(explicit(uuid, generated).changes.map((change) => change.path)).toEqual([uuid, generated])
  git('add', uuid)
  expect(changed()).toContainEqual({ path: uuid, status: 'A' })
  commit()
  write(generated, 'changed')
  git('rm', '--cached', uuid)
  expect(changed()).toEqual([generated, uuid].map((path) => ({ path, status: 'M' })))
  commit(generated)
  expect(changed('HEAD~1')).toContainEqual({ path: uuid, status: 'M' })
})

it('无 Git 和空仓允许现存项目文件，拒绝目录、越界、拼错及从未提交的缺失文件', () => {
  const { cwd, git, write, explicit } = fixture()
  write('dir/file')
  symlinkSync(tmpdir(), join(cwd, 'outside'))
  symlinkSync(join(cwd, 'dir/file'), join(cwd, 'inside'))
  expect(explicit(join(cwd, 'dir/file'), './dir/file', 'inside').changes).toEqual([
    { path: 'dir/file', status: 'M' },
    { path: 'inside', status: 'M' },
  ])
  for (const path of ['dir', 'outside', '../file', 'typo', '-x']) {
    expect(() => explicit(path)).toThrow(/无效项目文件/)
  }
  git('init', '-q')
  git('add', 'dir/file')
  rmSync(join(cwd, 'dir/file'))
  expect(() => explicit('dir/file')).toThrow(/无效项目文件/)
})

it('只接受基线确实发生的删除，保留暂存后又修改的最终内容状态', () => {
  const { cwd, git, write, commit, changed, explicit } = fixture()
  git('init', '-q')
  write('gone')
  write('edited')
  commit()
  rmSync(join(cwd, 'gone'))
  expect(explicit('gone').changes).toEqual([{ path: 'gone', status: 'D' }])
  write('edited', 'staged')
  git('add', '-u')
  write('edited', 'final')
  expect(explicit('edited', 'gone').changes).toEqual(changed())
  expect(() => explicit('typo')).toThrow(/无效项目文件/)
})

it.each([false, true])('从任一端补齐移动，不带入并行任务或写入索引，已暂存 %s', (staged) => {
  const { cwd, git, write, commit, explicit } = fixture()
  git('init', '-q')
  const from = '旧 文件'
  const to = 'new\nfile'
  write(from)
  write('other')
  commit()
  renameSync(join(cwd, from), join(cwd, to))
  if (staged) {
    git('add', '-A')
  }
  write('other', 'edit')
  write('parallel')
  const before = git('status', '--porcelain')
  for (const paths of [[from], [to], [from, to]]) {
    const { changes, warning } = explicit(...paths)
    expect(changes.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
      { path: to, status: 'A' },
      { path: from, status: 'D' },
    ])
    expect(warning).toBe('')
  }
  expect(git('status', '--porcelain')).toEqual(before)
})

it('移动候选不唯一或内容变化时仅提示复核，保留显式范围', () => {
  const { cwd, git, write, commit, explicit } = fixture()
  git('init', '-q')
  write('old')
  write('parallel')
  commit()
  rmSync(join(cwd, 'old'))
  write('one', 'old')
  write('two', 'old')
  expect(explicit('old')).toEqual({
    changes: [{ path: 'old', status: 'D' }],
    warning: expect.stringMatching(/--changed.*复核/),
  })
  write('one', 'edited')
  write('two', 'other')
  expect(explicit('one').warning).toMatch(/--changed.*复核/)
  expect(explicit('parallel').warning).toBe('')
})

it('自动补齐的重命名目标也必须位于项目内', () => {
  const { cwd, git, commit, explicit } = fixture()
  git('init', '-q')
  symlinkSync(import.meta.filename, join(cwd, 'before'))
  commit()
  git('mv', 'before', 'after')
  expect(() => explicit('before')).toThrow(/无效项目文件：after/)
})
