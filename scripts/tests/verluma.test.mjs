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

import { templateBaseline } from '../upgrade/verluma.ts'

const cli = join(import.meta.dirname, '../upgrade/verluma.ts')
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

it('升级只读对照旧清单、实际资产与显式表格选择，不把旧解析器视作已安装组件', () => {
  const read = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, 'tables', '--project', adopter, '--json', ...args], {
        encoding: 'utf8',
      }),
    )
  const previous = JSON.stringify({
    ...baseline,
    modules: ['context-engine', 'exports', 'imports'],
  })
  put(adopter, previous, 'verluma.lock')
  mkdirSync(join(adopter, 'libs/csv/dist'), { recursive: true })
  put(adopter, '{}', 'libs/csv/package.json')
  put(adopter, 'asset', 'libs/csv/dist/csv.wasm')
  expect(read()).toMatchObject({ legacy: true, previous: ['csv'], proposed: null })
  const plan = read('--tables', 'excelize')
  expect(plan.assets[0].missing).toEqual(['libs/csv/dist/csv-worker.mjs'])
  expect(plan).toMatchObject({ added: ['excelize'], removed: ['csv'] })
  expect(plan.warnings.join(' ')).toContain('CONTEXT_PARSER')
  expect(readFileSync(join(adopter, 'verluma.lock'), 'utf8')).toBe(previous)
  put(adopter, JSON.stringify({ ...baseline, modules: ['context-engine'] }), 'verluma.lock')
  expect(read().previous).toEqual([])
  put(adopter, JSON.stringify({ ...baseline, modules: ['csv', 'context-engine'] }), 'verluma.lock')
  expect(read('--tables', 'none')).toMatchObject({
    legacy: false,
    previous: ['csv'],
    removed: ['csv'],
  })
})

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

function renameProject(files, name = 'acme-cloud') {
  const root = join(import.meta.dirname, '../..')
  for (const path of files) {
    mkdirSync(dirname(join(adopter, path)), { recursive: true })
    cpSync(join(root, path), join(adopter, path))
  }
  execFileSync(process.execPath, [join(root, 'scripts/codegen/rename.ts'), name], {
    cwd: adopter,
  })
  return (path) => readFileSync(join(adopter, path), 'utf8')
}

it('改名参数误写或与数据库预留名称冲突时拒绝写入', () => {
  put(adopter, '# Verluma\n', 'README.md')
  const script = join(import.meta.dirname, '../codegen/rename.ts')
  for (const args of [
    ['acme-cloud', '--dryrun'],
    ['acme-cloud', 'other-name'],
    ['postgres'],
    ['template0'],
    ['template1'],
    ['hatchet'],
    ['pg'],
    ['pg-app'],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: adopter })
    expect(result.status).toBe(1)
    expect(readFileSync(join(adopter, 'README.md'), 'utf8')).toBe('# Verluma\n')
  }
})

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
  const init = 'scripts/deploy/compose/init.sql'
  const compose = 'scripts/deploy/compose/compose.yml'
  const smoke = 'scripts/docker/smoke-api.ts'
  const read = renameProject(['.env.example', 'docker-compose.yml', sql, init, compose, smoke])
  const env = parseEnv(read('.env.example'))
  const { username, pathname } = new URL(env.DATABASE_URL)
  expect(username).toBe('acme_cloud_app')
  expect(pathname).toBe('/acme-cloud')
  expect(new URL(env.DATABASE_MIGRATE_URL).pathname).toBe(pathname)
  const database = pathname.slice(1)
  expect(read('docker-compose.yml')).toContain(`POSTGRES_DB: '${database}'`)
  const owner = 'acme_cloud_owner'
  const setup = read(init)
  expect(setup).toContain(`CREATE DATABASE "${database}" OWNER ${owner};`)
  expect(setup).toContain(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC;`)
  expect(setup).toContain(`GRANT CONNECT ON DATABASE "${database}" TO ${username};`)
  expect(setup).toContain(`\\connect ${database}\n`)
  for (const source of [read(compose), read(smoke)]) {
    const connections = source
      .replaceAll(/\$\{[^}]+\}/g, 'fixture')
      .match(/postgres:\/\/[^\s'"`]+/g)
    const endpoints = connections.map((value) => new URL(value))
    expect(new Set(endpoints.map((url) => url.username))).toEqual(new Set([username, owner]))
    expect(new Set(endpoints.map((url) => url.pathname))).toEqual(new Set([pathname]))
  }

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

it('短项目名也能创建开发存储卷并按脚本原有标记重复启动', () => {
  const script = 'scripts/deploy/storage/volume.sh'
  const read = renameProject(['docker-compose.yml', script], 'ab')
  const compose = read('docker-compose.yml')
  const id = compose.match(/VGW_VOLUME_ID: (\S+)/)[1]
  expect(id).toMatch(/^ab-/)
  expect(id.length).toBeGreaterThanOrEqual(16)
  const marker = compose.match(/! -e \/store\/(\S+) /)[1]
  expect(read(script)).toContain(`$dir/${marker}`)
})

it('改名后复验说明、客户端和服务端使用相同的请求头', () => {
  const spec = 'apps/api/src/http/admin-rpc-spec.ts'
  const client = 'apps/admin/src/lib/orpc.ts'
  const context = 'apps/api/src/http/context.ts'
  const read = renameProject([spec, client, context])
  const header = read(spec)
    .toLowerCase()
    .match(/x-[\w-]+-step-up/)[0]
  expect(read(client)).toContain(`'${header}'`)
  expect(read(context)).toContain(`'${header}'`)
})

it('改名后仍按上游包名裁剪修复中的可选依赖', () => {
  renameProject(['scripts/dev/template-project.ts'])
  const script = `
    import { readFileSync } from 'node:fs'
    import { projectTemplateFile } from './scripts/dev/template-project.ts'
    process.stdout.write(projectTemplateFile('apps/api/package.json', readFileSync(0), new Set()))
  `
  const projected = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: adopter,
    input: readFileSync(join(import.meta.dirname, '../../apps/api/package.json')),
  })
  const dependencies = Object.keys(JSON.parse(projected).dependencies)
  expect(dependencies).toContain('@verluma/db')
  for (const name of ['@verluma/csv', '@verluma/excelize', '@verluma/typst']) {
    expect(dependencies).not.toContain(name)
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
    'AGENTS.md',
    'README.md',
    'docs/assets/verluma-banner.jpg',
    guide,
    'scripts/upgrade/verluma.ts',
    'scripts/dev/dev-console-binary.ts',
    'scripts/verify/verify.ts',
    'scripts/oxlint-verluma-plugin.mjs',
  ])
  const pkg = JSON.parse(read('package.json'))
  expect(pkg.name).toBe('acme-cloud')
  expect(pkg.scripts.verluma).toBe('node scripts/upgrade/verluma.ts')
  const result = execFileSync(
    process.execPath,
    [join(adopter, 'scripts/upgrade/verluma.ts'), 'diff', 'example.txt', '--to', 'HEAD'],
    { cwd: adopter, encoding: 'utf8', env: { ...process.env, VERLUMA_UPSTREAM: template } },
  )
  expect(result).toContain('仅上游改')
  const readme = read('README.md')
  expect(existsSync(join(adopter, readme.match(/<img src="([^"]+)"/)[1]))).toBe(true)
  expect(readme).toContain('pnpm verluma diff')
  expect(readme).toContain('verluma.lock')
  expect(readme).toContain('VERLUMA_UPSTREAM=../verluma')
  expect(readme).toContain('`../verluma`')
  expect(read('AGENTS.md')).toContain('pnpm run verluma updates --json')
  expect(read('scripts/dev/dev-console-binary.ts')).toContain("'verluma-dev-console'")
  expect(read('scripts/verify/verify.ts')).toContain('oxlint-verluma-plugin')
  expect(read(guide)).toContain('pnpm --filter @acme-cloud/admin typecheck')
  expect(read('.agents/private.md')).toBe('Verluma')
  expect(read('.cache/private.md')).toBe('Verluma')
  const plugin = read('scripts/oxlint-verluma-plugin.mjs')
  expect(plugin).toContain("'@acme-cloud/registry-plugin/deliverables'")
  const config = JSON.parse(read('.oxlintrc.json'))
  expect(config.jsPlugins).toContain('./scripts/oxlint-verluma-plugin.mjs')
  expect(config.rules['acme-cloud/module-manifest-file-glob']).toBe('error')
})
