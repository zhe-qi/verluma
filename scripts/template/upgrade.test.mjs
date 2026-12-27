import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { changedPaths } from '../upgrade/upgrade-catalog.ts'
import { templateBaseline } from '../upgrade/verluma.ts'

const cli = join(import.meta.dirname, '../upgrade/verluma.ts')
let temp, upstream, project, lock, catalog
const first = 'fix-a'
const second = 'fix-b'
const unchanged = Array.from({ length: 25 }, (_, index) => `line-${index}`).join('\n')
const original = `a-old\n${unchanged}\nb-old\n`
const path = 'business.txt'
const version = 'v0.1.0'
const manifest = `scripts/template/releases/${version}.json`

function git(cwd, ...args) {
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8' }).trim()
}

function commit(cwd, name) {
  git(cwd, 'add', '-A')
  git(
    cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    name,
  )
  return git(cwd, 'rev-parse', 'HEAD')
}

function put(where, file, data) {
  const target = join(where, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, data)
}
const read = (file) => readFileSync(join(project, file), 'utf8')
const args = (...params) => [cli, ...params, '--upstream', upstream, '--json']

function invoke({ command, args }) {
  const result = spawnSync(command, args, {
    cwd: project,
    encoding: 'utf8',
    // CLI 故意保留补丁和冲突证据，测试结束时随各自的夹具清理。
    env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
  })
  return { code: result.status, json: JSON.parse(result.stdout), stderr: result.stderr }
}

function run(...params) {
  return invoke({ command: process.execPath, args: args(...params) })
}

function publish() {
  put(upstream, manifest, JSON.stringify(catalog))
  const tagCommit = commit(upstream, 'release')
  git(upstream, 'tag', '-f', version, tagCommit)
}

function describe(sha, special = {}) {
  return changedPaths(upstream, sha).map((file) => ({
    path: file,
    ...(special[file] ?? {
      before: { kind: 'source', modules: [] },
      after: { kind: 'source', modules: [] },
    }),
  }))
}

function fix(id, sha, files, verifyArgs) {
  return {
    id,
    summary: `summary for ${id}`,
    requires: [],
    modules: [],
    manual: [],
    commits: [{ sha, files }],
    verify: [
      {
        script: 'scripts/template/verify-fixes/behavior.mjs',
        label: '实际业务输出',
        args: verifyArgs,
      },
    ],
  }
}

function patch(id) {
  const result = run('patch', id)
  expect(result).toMatchObject({ code: 0, json: { status: 'ready', reason: 'patch_checked' } })
  return result.json.patchPath
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'verluma-upgrade-test-'))
  upstream = join(temp, 'upstream')
  project = join(temp, 'project')
  git(temp, 'init', '-q', upstream)
  git(temp, 'init', '-q', project)
  const readme =
    '# App\n\n<!-- template:start -->\nInternal template notes\n<!-- template:end -->\n\nfirst line\n'
  const pkg = {
    name: 'template',
    scripts: {
      'ai:eval': 'omit',
      template: 'omit',
      'test:scope': 'omit',
      'template:check': 'omit',
      'check:ci': 'check && pnpm template:check',
      'gen:check': 'node verify-generated.cjs',
    },
  }
  const rule = (kind, modules = []) => ({ kind, modules })
  const old = 'old-department.txt'
  const renamed = 'new-ai.txt'
  const generated = 'registry.gen.ts'
  put(upstream, path, original)
  put(upstream, 'README.md', readme)
  put(upstream, 'package.json', JSON.stringify(pkg, null, 2) + '\n')
  put(upstream, old, 'owned by installed module\n')
  put(upstream, generated, 'full upstream registry\n')
  put(
    upstream,
    'scripts/template/verify-fixes/behavior.mjs',
    `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    assert.ok(readFileSync('business.txt', 'utf8').includes(process.argv[2]), process.argv[2])
    console.log('verifier wrote a diagnostic')
  `,
  )
  commit(upstream, 'baseline')
  lock = templateBaseline(upstream, ['departments'])
  put(project, 'verluma.lock', JSON.stringify(lock, null, 2) + '\n')
  put(project, path, original)
  put(project, 'README.md', '# App\n\nfirst line\n')
  put(
    project,
    'package.json',
    JSON.stringify(
      {
        name: 'local-brand',
        scripts: { 'check:ci': 'check', 'gen:check': 'node verify-generated.cjs' },
      },
      null,
      2,
    ) + '\n',
  )
  put(project, old, readFileSync(join(upstream, old)))
  put(
    project,
    'verify-generated.cjs',
    `
    const { readFileSync } = require('node:fs')
    if (readFileSync('registry.gen.ts', 'utf8') !== 'department regenerated\\n') process.exitCode = 1
  `,
  )
  put(project, generated, 'department baseline\n')
  commit(project, 'business project')

  put(upstream, path, original.replace('a-old', 'a-fixed'))
  put(upstream, 'README.md', readme.replace('first line', 'fixed readme'))
  put(
    upstream,
    'package.json',
    JSON.stringify(
      {
        ...pkg,
        scripts: { ...pkg.scripts, 'check:ci': 'check && verify && pnpm template:check' },
      },
      null,
      2,
    ) + '\n',
  )
  put(upstream, generated, 'full upstream registry with fix\n')
  put(upstream, renamed, readFileSync(join(upstream, old)))
  rmSync(join(upstream, old))
  const a = commit(upstream, 'fix A')
  put(upstream, path, original.replace('a-old', 'a-fixed').replace('b-old', 'b-fixed'))
  const b = commit(upstream, 'fix B')
  catalog = {
    protocolVersion: 1,
    version,
    fixes: [
      fix(
        first,
        a,
        describe(a, {
          [old]: { before: rule('source', ['departments']), after: null },
          [renamed]: { before: null, after: rule('source', ['ai']) },
          [generated]: { before: rule('registry'), after: rule('registry') },
        }),
        ['a-fixed'],
      ),
      fix(second, b, describe(b), ['b-fixed']),
    ],
  }
  publish()
})

afterEach(() => rmSync(temp, { recursive: true, force: true }))

it('使用正式标签选择 A，保留暂存区与业务内容，在两个断点后恢复', () => {
  put(project, path, original.replace('line-8', 'staged'))
  git(project, 'add', path)
  put(project, path, read(path).replace('line-15', 'unstaged'))
  put(project, 'private-notes.txt', 'untracked business')
  const staged = git(project, 'diff', '--cached', '--binary')
  expect(run('updates').json.updates.map(({ status }) => status)).toEqual([
    'available',
    'available',
  ])
  const file = patch(first)
  expect(readFileSync(file, 'utf8')).toContain('a-fixed')
  expect(readFileSync(file, 'utf8')).not.toContain('b-fixed')
  expect(run('patch', first, '--apply', file).json).toMatchObject({
    status: 'needs_verification',
    reason: 'patch_applied',
  })
  expect(read(path)).toContain('b-old')
  expect(read(path)).toContain('unstaged')
  expect(read('private-notes.txt')).toBe('untracked business')
  expect(git(project, 'diff', '--cached', '--binary')).toBe(staged)
  expect(read('README.md')).toBe('# App\n\nfixed readme\n')
  expect(JSON.parse(read('package.json'))).toMatchObject({
    name: 'local-brand',
    scripts: { 'check:ci': 'check && verify' },
  })
  expect(read('package.json')).not.toContain('test:scope')
  expect(existsSync(join(project, 'old-department.txt'))).toBe(false)
  expect(existsSync(join(project, 'new-ai.txt'))).toBe(false)
  expect(read('registry.gen.ts')).toBe('department baseline\n')
  expect(run('patch', first).json.status).toBe('needs_verification')
  expect(run('patch', first, '--accept')).toMatchObject({
    code: 2,
    json: {
      reason: 'verification_failed',
      verification: { label: '注册表生成结果' },
    },
  })
  expect(JSON.parse(read('verluma.lock'))).toEqual(lock)
  put(project, 'registry.gen.ts', 'department regenerated\n')
  const checked = run('patch', first, '--verify')
  expect(checked.json.reason).toBe('verified_awaiting_acceptance')
  expect(checked.stderr).toContain('verifier wrote a diagnostic')
  expect(JSON.parse(read('verluma.lock'))).toEqual(lock)
  const verified = read(path)
  put(project, path, verified.replace('a-fixed', 'a-old'))
  expect(run('patch', first, '--accept')).toMatchObject({
    code: 2,
    json: { reason: 'verification_failed' },
  })
  expect(JSON.parse(read('verluma.lock'))).toEqual(lock)
  put(project, path, verified)
  expect(run('patch', first, '--accept').json.status).toBe('accepted')
  const accepted = read('verluma.lock')
  expect(JSON.parse(accepted)).toEqual({
    ...lock,
    acceptedFixes: [{ id: first, version, commits: [catalog.fixes[0].commits[0].sha] }],
  })
  expect(run('patch', first, '--accept').json.status).toBe('accepted')
  expect(read('verluma.lock')).toBe(accepted)
  expect(run('updates').json.updates).toMatchObject([
    { id: first, status: 'accepted' },
    { id: second, status: 'available' },
  ])
})

it('拒绝过期计划，重新生成后才应用整份补丁', () => {
  const file = patch(second)
  put(project, path, original.replace('line-12', 'changed after precheck'))
  const retry = run('patch', second, '--apply', file)
  expect(retry.json).toMatchObject({ status: 'ready', reason: 'patch_regenerated' })
  expect(read(path)).toContain('b-old')
  expect(run('patch', second, '--apply', retry.json.patchPath).json.reason).toBe('patch_applied')
  expect(read(path)).toContain('a-old')
  expect(read(path)).toContain('changed after precheck')
  expect(read(path)).toContain('b-fixed')
})

it('应用文本修复时保留 Git 检出的 CRLF 与位置无关的本地改动', () => {
  git(project, 'config', 'core.autocrlf', 'true')
  const local = original.replace('line-12', 'business').replaceAll('\n', '\r\n')
  put(project, path, local)
  expect(run('patch', second, '--apply', patch(second)).json.reason).toBe('patch_applied')
  expect(read(path)).toBe(local.replace('b-old', 'b-fixed'))
})

it('返回冲突的三方证据，人工解决后按行为确认', () => {
  put(project, path, original.replace('b-old', 'business replacement'))
  const conflict = run('patch', second)
  expect(conflict).toMatchObject({
    code: 2,
    json: { id: second, status: 'conflict', conflicts: [{ path, reason: 'overlapping_changes' }] },
  })
  const [evidence] = conflict.json.conflicts
  expect(readFileSync(evidence.base, 'utf8')).toContain('b-old')
  expect(readFileSync(evidence.local, 'utf8')).toContain('business replacement')
  expect(readFileSync(evidence.upstream, 'utf8')).toContain('b-fixed')
  expect(readFileSync(evidence.sections, 'utf8')).toContain('<<<<<<< local')
  expect(read(path)).toContain('business replacement')
  expect(run('patch', second, '--accept').json.reason).toBe('verification_failed')
  expect(run('updates').json.updates[1].status).toBe('available')
  put(project, path, read(path).replace('business replacement', 'business replacement and b-fixed'))
  expect(run('patch', second, '--accept').json.status).toBe('accepted')
  expect(read(path)).toContain('business replacement and b-fixed')
})

it('并行确认两条互不依赖的修复保持两条记录', async () => {
  expect(run('patch', second, '--apply', patch(second)).json.reason).toBe('patch_applied')
  expect(run('patch', first, '--apply', patch(first)).json.reason).toBe('patch_applied')
  put(project, 'registry.gen.ts', 'department regenerated\n')
  const results = await Promise.all(
    [first, second].map((id) =>
      promisify(execFile)(process.execPath, args('patch', id, '--accept'), { cwd: project }),
    ),
  )
  expect(results.map(({ stdout }) => JSON.parse(stdout).status)).toEqual(['accepted', 'accepted'])
  expect(
    JSON.parse(read('verluma.lock'))
      .acceptedFixes.map(({ id }) => id)
      .sort(),
  ).toEqual([first, second])
})

it('处理模块、前置依赖、无效基线和参数错误，JSON 始终只有一个值', () => {
  catalog.fixes[0].modules = ['ai']
  catalog.fixes[1].requires = [first]
  publish()
  expect(run('updates').json.updates).toMatchObject([
    { reason: 'missing_modules' },
    { reason: 'missing_prerequisites' },
  ])
  expect(run('patch', second)).toMatchObject({ code: 2, json: { reason: 'missing_prerequisites' } })
  expect(run('patch', 'unknown')).toMatchObject({ code: 1, json: { reason: 'unknown_fix' } })
  expect(run('patch', second, '--accept', '--verify')).toMatchObject({
    code: 1,
    json: { reason: 'invalid_arguments' },
  })
  put(project, 'verluma.lock', JSON.stringify({ ...lock, sourceDirty: undefined }))
  expect(run('updates')).toMatchObject({ code: 2, json: { reason: 'baseline_unverified' } })
  put(project, 'verluma.lock', JSON.stringify({ ...lock, baselineTree: '0'.repeat(40) }))
  expect(run('updates')).toMatchObject({
    code: 2,
    json: { reason: 'baseline_unverified', next: { steps: expect.any(Array) } },
  })
})

it('拒绝循环、重复和未从发布标签可达的修复引用', () => {
  catalog.fixes[0].requires = [second]
  catalog.fixes[1].requires = [first]
  publish()
  expect(run('updates')).toMatchObject({
    code: 1,
    json: { detail: expect.stringContaining('循环') },
  })
  catalog.fixes[0].requires = []
  catalog.fixes[1].id = first
  publish()
  expect(run('updates')).toMatchObject({
    code: 1,
    json: { detail: expect.stringContaining('重复') },
  })
  catalog.fixes[1].id = second
  catalog.fixes[1].commits[0].sha = '0'.repeat(40)
  publish()
  expect(run('updates')).toMatchObject({ code: 1, json: { reason: 'command_failed' } })
})

it('从干净的新基线识别已随模板交付的修复', () => {
  put(project, 'verluma.lock', JSON.stringify(templateBaseline(upstream, ['departments'])))
  expect(run('updates').json.updates).toMatchObject([
    { status: 'accepted', reason: 'included_in_baseline' },
    { status: 'accepted', reason: 'included_in_baseline' },
  ])
})

it('有未提交改动的模板已包含修复时先验证行为，验证失败仍可重新生成补丁', () => {
  put(upstream, 'uncommitted.md', '本地说明')
  const dirty = templateBaseline(upstream, ['departments'])
  put(project, 'verluma.lock', JSON.stringify(dirty))
  put(project, path, original.replace('b-old', 'b-fixed with local changes'))
  const item = run('updates').json.updates.find(({ id }) => id === second)
  expect(item.status).toBe('available')
  expect(item.next.args).toContain('--verify')
  expect(invoke(item.next).json.reason).toBe('verified_awaiting_acceptance')
  expect(JSON.parse(read('verluma.lock'))).toEqual(dirty)

  put(project, path, original)
  const retry = invoke(item.next)
  expect(retry.json.reason).toBe('verification_failed')
  const plan = invoke(retry.json.next).json
  expect(plan.status).toBe('ready')
  expect(readFileSync(plan.patchPath, 'utf8')).toContain('b-fixed')
})
