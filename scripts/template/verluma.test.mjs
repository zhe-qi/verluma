import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { parseEnv } from 'node:util'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { templateBaseline } from '../dev/verluma.ts'

const cli = join(import.meta.dirname, '../dev/verluma.ts')
let temp, template, adopter, baseline

function git(cwd, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    encoding: 'utf8',
  }).trim()
}

function commit(repo, message) {
  git(repo, 'add', '-A')
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    message,
  )
}

function put(repo, contents, name = 'example.txt') {
  writeFileSync(join(repo, name), contents)
}

function diff(path = 'example.txt', ...options) {
  return spawnSync(process.execPath, [cli, 'diff', path, '--upstream', template, ...options], {
    cwd: adopter,
    encoding: 'utf8',
  })
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'verluma-git-'))
  template = join(temp, 'template')
  adopter = join(temp, 'adopter')
  git(temp, 'init', '-q', template)
  git(temp, 'init', '-q', adopter)
  put(template, 'before\n')
  commit(template, 'baseline')
  baseline = templateBaseline(template, ['ops', 'ai'])
  put(adopter, JSON.stringify(baseline), 'verluma.lock')
  put(adopter, 'before\n')
  commit(adopter, 'unrelated root')
  put(template, 'after\n')
  commit(template, 'fix')
})

afterEach(() => rmSync(temp, { recursive: true, force: true }))

it('基线记录精确提交、树及模块，保留非标签和脏工作树的来源', () => {
  expect(baseline).toEqual({
    baselineCommit: git(template, 'rev-parse', 'HEAD^'),
    baselineTree: git(template, 'rev-parse', 'HEAD^^{tree}'),
    baselineTag: null,
    sourceDirty: false,
    modules: ['ai', 'ops'],
  })
  git(
    template,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'tag',
    '-a',
    'v1.0.0',
    '-m',
    'release',
  )
  const clean = templateBaseline(template, [])
  expect(clean.baselineTag).toBe('v1.0.0')
  put(template, 'copied from a dirty working tree\n')
  const dirty = templateBaseline(template, [])
  expect(dirty).toEqual({ ...clean, sourceDirty: true })
  put(adopter, JSON.stringify(dirty), 'verluma.lock')
  put(adopter, readFileSync(join(template, 'example.txt')))
  expect(diff().stdout).toContain('仅本地改')
})

it('从独立模板仓库取最新稳定版本，忽略采用者标签、预发布和基线标签移动', () => {
  git(template, 'tag', 'v2.9.0', baseline.baselineCommit)
  git(template, 'tag', '2.10.0')
  git(template, 'tag', 'v3.0.0-beta.1', baseline.baselineCommit)
  git(adopter, 'tag', 'v99.0.0')
  put(adopter, JSON.stringify({ ...baseline, baselineTag: 'v2.9.0' }), 'verluma.lock')
  git(template, 'tag', '-f', 'v2.9.0')
  const result = diff()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('(refs/tags/2.10.0)')
  expect(result.stdout).toContain('仅上游改')
  expect(result.stdout).toContain('-before\n+after')
})

it('显式目标、无改动与仅本地未暂存改动', () => {
  expect(diff().stderr).toContain('--to')
  expect(diff('example.txt', '--to', baseline.baselineCommit).stdout).toContain('无改动')
  put(adopter, 'my local edit\n')
  const result = diff('example.txt', '--to', baseline.baselineCommit)
  expect(result.stdout).toContain('仅本地改')
  expect(result.stdout).toContain('+my local edit')
})

it('干净的 CRLF 检出按 Git 文本规则比对，保留二进制文件的原始字节', () => {
  git(adopter, 'config', 'core.autocrlf', 'true')
  put(adopter, 'before\r\n')
  expect(git(adopter, 'diff', 'HEAD', '--', 'example.txt')).toBe('')
  expect(diff('example.txt', '--to', baseline.baselineCommit).stdout).toContain('无改动')
  expect(diff('example.txt', '--to', 'HEAD').stdout).toContain('仅上游改')
  put(adopter, 'example.txt -text\n', '.gitattributes')
  expect(diff('example.txt', '--to', baseline.baselineCommit).stdout).toContain('仅本地改')
})

it('三方冲突仅输出到终端，保留两个仓库的状态、索引、refs 和文件', () => {
  put(adopter, 'staged\n')
  git(adopter, 'add', 'example.txt')
  put(adopter, 'working tree\n')
  const snapshot = (repo) => ({
    status: git(repo, 'status', '--porcelain=v1'),
    refs: git(repo, 'show-ref'),
    index: readFileSync(join(repo, '.git/index')),
    file: readFileSync(join(repo, 'example.txt')),
    lock: existsSync(join(repo, 'verluma.lock')) && readFileSync(join(repo, 'verluma.lock')),
  })
  const before = [snapshot(adopter), snapshot(template)]
  const result = diff('example.txt', '--to', 'HEAD')
  expect(result.status).toBe(0)
  for (const text of [
    '双方都改（需人工合并）',
    '<<<<<<< local',
    'working tree',
    '||||||| base',
    'before',
    '=======',
    'after',
    '>>>>>>> upstream',
  ]) {
    expect(result.stdout).toContain(text)
  }
  expect([snapshot(adopter), snapshot(template)]).toEqual(before)
})

it('基线不可达、树不匹配或旧工程缺少 lock 均可显式指定基线', () => {
  for (const [field, value] of [
    ['baselineCommit', 'f'.repeat(40)],
    ['baselineTree', 'f'.repeat(40)],
  ]) {
    put(adopter, JSON.stringify({ ...baseline, [field]: value }), 'verluma.lock')
    expect(diff('example.txt', '--to', 'HEAD').status).toBe(1)
    expect(diff('example.txt', '--to', 'HEAD').stderr).toContain('--base')
    expect(diff('example.txt', '--base', 'HEAD^', '--to', 'HEAD').stdout).toContain('仅上游改')
  }
  rmSync(join(adopter, 'verluma.lock'))
  expect(diff('example.txt', '--base', 'HEAD^', '--to', 'HEAD').stdout).toContain('仅上游改')
  expect(existsSync(join(adopter, 'verluma.lock'))).toBe(false)
})

it('新增和删除按文件存在性判断，包括空文件和特殊路径字符', () => {
  const file = 'add [1]*.txt'
  put(template, '', file)
  rmSync(join(template, 'example.txt'))
  commit(template, 'add and remove')
  expect(diff(file, '--to', 'HEAD').stdout).toContain('仅上游改')
  expect(diff('example.txt', '--to', 'HEAD').stdout).toContain('-before')
  put(adopter, '', file)
  expect(diff(file, '--to', 'HEAD').stdout).toContain('双方都改（结果相同）')
})

function renameProject(files) {
  const root = join(import.meta.dirname, '../..')
  for (const path of files) {
    mkdirSync(dirname(join(adopter, path)), { recursive: true })
    cpSync(join(root, path), join(adopter, path))
  }
  execFileSync(process.execPath, [join(root, 'scripts/codegen/rename.ts'), 'acme-cloud'], {
    cwd: adopter,
  })
  return (path) => readFileSync(join(adopter, path), 'utf8')
}

it('带连字符的项目名保持注册表和 Redis 命令的 TypeScript 标识符有效', () => {
  const files = [
    'libs/registry-plugin/src/vite-plugin.ts',
    'libs/registry-plugin/src/index.ts',
    'apps/api/dev/dev.ts',
    'apps/api/src/infra/redis.layer.ts',
  ]
  const read = renameProject(files)
  for (const file of files) {
    expect(() => stripTypeScriptTypes(read(file), { sourceUrl: file })).not.toThrow()
  }
})

it('导入导出包随项目改名，Go 命令路径与 Cargo 产物仍匹配源码', () => {
  const read = renameProject([
    'Dockerfile',
    'libs/excelize/package.json',
    'libs/excelize/scripts/build.mjs',
    'libs/excelize/src/process.ts',
    'libs/excelize/go/cmd/verluma-excelize/main.go',
    'libs/csv/package.json',
    'libs/csv/scripts/build.mjs',
    'libs/csv/rust/Cargo.toml',
  ])
  for (const pkg of ['excelize', 'csv']) {
    expect(JSON.parse(read('libs/' + pkg + '/package.json')).name).toBe('@acme-cloud/' + pkg)
  }
  expect(read('Dockerfile')).toContain('--filter @acme-cloud/csv build')
  expect(read('Dockerfile')).toContain('./cmd/verluma-excelize')
  expect(read('libs/excelize/scripts/build.mjs')).toContain('./cmd/verluma-excelize')
  expect(read('libs/excelize/src/process.ts')).toContain("'verluma-excelize.exe'")
  expect(read('libs/excelize/go/cmd/verluma-excelize/main.go')).toContain('verluma.local/excelize')
  expect(read('libs/csv/rust/Cargo.toml')).toContain('name = "verluma-csv"')
  expect(read('libs/csv/scripts/build.mjs')).toContain('release/verluma_csv.wasm')
})

it('带连字符的项目名使 Compose、连接 URL 和数据库初始化授权保持一致', async () => {
  const sql = 'scripts/docker/postgres/init-roles.sql'
  const read = renameProject(['.env.example', 'docker-compose.yml', sql])
  const env = parseEnv(read('.env.example'))
  const { username, pathname } = new URL(env.DATABASE_URL)
  expect(username).toBe('acme_cloud_app')
  expect(pathname).toBe('/acme-cloud')
  expect(new URL(env.DATABASE_MIGRATE_URL).pathname).toBe(pathname)
  expect(read('docker-compose.yml')).toContain('POSTGRES_DB: ' + pathname.slice(1))

  const dbPackage = createRequire(new URL('../../libs/db/package.json', import.meta.url))
  const { PGlite } = dbPackage('@electric-sql/pglite')
  const pg = new PGlite()
  try {
    // 默认 PUBLIC 即可连接，须先移除才能判定初始化脚本是否真的给应用角色授权。
    await pg.exec('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC')
    await pg.exec(read(sql).split("SELECT 'CREATE DATABASE hatchet'")[0])
    const { rows } = await pg.query(
      "SELECT has_database_privilege($1, current_database(), 'CONNECT') AS allowed",
      [username],
    )
    expect(rows).toEqual([{ allowed: true }])
  } finally {
    await pg.close()
  }
})

it('改名后工具入口、基线文件和上游定位保持可用，lint 插件随工作区解析', () => {
  const guide = '.agents/skills/admin-crud-page/SKILL.md'
  for (const dir of ['.agents', '.cache']) {
    mkdirSync(join(adopter, dir))
    put(adopter, 'Verluma', dir + '/private.md')
  }
  const read = renameProject([
    'package.json',
    '.oxlintrc.json',
    'README.md',
    'docs/assets/verluma-banner.jpg',
    guide,
    'scripts/dev/verluma.ts',
    'scripts/oxlint-verluma-plugin.mjs',
  ])
  const pkg = JSON.parse(read('package.json'))
  expect(pkg.name).toBe('acme-cloud')
  expect(pkg.scripts.verluma).toBe('node scripts/dev/verluma.ts')
  const result = execFileSync(
    process.execPath,
    [join(adopter, 'scripts/dev/verluma.ts'), 'diff', 'example.txt', '--to', 'HEAD'],
    { cwd: adopter, encoding: 'utf8', env: { ...process.env, VERLUMA_UPSTREAM: template } },
  )
  expect(result).toContain('仅上游改')
  const readme = read('README.md')
  expect(existsSync(join(adopter, readme.match(/<img src="([^"]+)"/)[1]))).toBe(true)
  expect(readme).toContain('pnpm verluma diff')
  expect(readme).toContain('verluma.lock')
  expect(readme).toContain('VERLUMA_UPSTREAM=../verluma')
  expect(read(guide)).toContain('pnpm --filter @acme-cloud/admin typecheck')
  expect(read('.agents/private.md')).toBe('Verluma')
  expect(read('.cache/private.md')).toBe('Verluma')
  const plugin = read('scripts/oxlint-verluma-plugin.mjs')
  expect(plugin).toContain("'@acme-cloud/registry-plugin/deliverables'")
  const config = JSON.parse(read('.oxlintrc.json'))
  expect(config.jsPlugins).toContain('./scripts/oxlint-verluma-plugin.mjs')
  expect(config.rules['acme-cloud/module-manifest-file-glob']).toBe('error')
})
