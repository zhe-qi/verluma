import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { afterAll, beforeAll, expect, it } from 'vitest'

import { copyDeploymentFiles, seal, verify } from '../deploy/bundle.mjs'
import { deployment, layout } from '../deploy/selection.mjs'
import { describeTemplateFile, isProjectFile, isTransferSource } from '../template/delivery.ts'
import { planTestScopes } from '../template/modules.mjs'
import { fixFiles } from '../upgrade/upgrade-patch.ts'
import { readChangesFile } from '../verify/ci.mjs'

const root = resolve(import.meta.dirname, '../..')
let workspace
beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'verluma-tools-'))
})
afterAll(async () => {
  if (workspace) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 350 })
  }
})

const tantivy = 'apps/api/src/infra/context-engine/tantivy'
const tantivySources = ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/disk.rs', 'src/groups.rs']
const embeddingSources = ['embed.py', 'embed_test.py', 'embeddings.in', 'embeddings.lock']

it('向量组件只交付脚本、测试和依赖清单，不携带本机权重、缓存或额外脚本', () => {
  const infra = 'apps/api/src/infra/context-engine/'
  for (const file of [
    'apps/api/src/testing/context-engine/legacy-parser.ts',
    'apps/api/src/features/context-engine/parser.service.test.ts',
    ...['parser.py', 'parser_test.py', 'requirements.in', 'requirements.lock'].map(
      (name) => infra + name,
    ),
  ]) {
    expect(isProjectFile(file)).toBe(false)
  }
  for (const name of embeddingSources) {
    expect(describeTemplateFile(infra + name)).toEqual({
      kind: 'source',
      modules: ['context-engine'],
    })
  }
  for (const name of [
    'embed_local.py',
    'embed.py.bak',
    'embeddings-dev.lock',
    'embeddings.txt',
    'weights.onnx',
    'cache/embed.py',
    'target/embeddings.lock',
  ]) {
    expect(isProjectFile(infra + name)).toBe(false)
  }
})

it('只有上下文模块交付 Tantivy 的精确源码与锁文件，拒绝构建目录和旁路文件', () => {
  const files = tantivySources.map((name) => tantivy + '/' + name)
  for (const file of files) {
    expect(describeTemplateFile(file)).toEqual({ kind: 'source', modules: ['context-engine'] })
  }
  for (const name of [
    '.env',
    'Cargo.lock.bak',
    'src/debug.rs',
    'src/target/main.rs',
    'target/release/context-benchmark',
    'target/Cargo.toml',
    'cache/segment.json',
    'sample.md',
  ]) {
    expect(isProjectFile(tantivy + '/' + name)).toBe(false)
  }
})

it('已跟踪与未跟踪的表格源码各归对应组件，升级均剔除实验和编译产物', () => {
  const sources = [
    'libs/excelize/go/go.mod',
    'libs/excelize/go/go.sum',
    'libs/excelize/go/internal/read.go',
    'libs/excelize/go/internal/protocol_test.go',
    'libs/excelize/scripts/build.mjs',
    'libs/excelize/scripts/check.mjs',
    'libs/excelize/LICENSES.md',
    'libs/csv/LICENSES.md',
    'libs/csv/rust/Cargo.lock',
    'libs/csv/rust/Cargo.toml',
    'libs/csv/rust/src/lib.rs',
    'libs/csv/scripts/build.mjs',
    'libs/csv/src/index.ts',
  ]
  const excluded = [
    'libs/excelize/bin/linux-x64/verluma-excelize',
    'libs/excelize/bin/fake.ts',
    'libs/excelize/go/user.xlsx',
    'libs/excelize/go/key.json',
    'libs/excelize/go/node_modules/fixture.go',
    'libs/excelize/src/.private.ts',
    'libs/excelize/file.go',
    'libs/csv/rust/token.json',
    'libs/csv/rust/target/build/tmp.rs',
    'libs/csv/rust/src/target/tmp.rs',
    'libs/csv/src/experiment/local.ts',
    'libs/csv/experiment/stream.mjs',
    'libs/csv/README.md',
    'libs/csv/load.md',
    'libs/csv/dist/csv-worker.mjs',
    'libs/csv/dist/csv.wasm',
    'libs/another/src/file.go',
    'libs/another/src/lib.rs',
    'docs/excelize.md',
    'docs/csv.md',
  ]
  for (const file of sources) {
    expect(isTransferSource(file)).toBe(true)
    expect(describeTemplateFile(file)).toEqual({ kind: 'source', modules: [file.split('/')[1]] })
  }
  for (const file of excluded) {
    expect(isTransferSource(file)).toBe(false)
    expect(isProjectFile(file)).toBe(false)
  }
  const files = sources.map((path) => ({ path, before: null, after: describeTemplateFile(path) }))
  for (const selected of [
    new Set(),
    new Set(['exports', 'imports']),
    new Set(['excelize']),
    new Set(['csv']),
    new Set(['excelize', 'csv']),
  ]) {
    const retained = sources.filter((file) => selected.has(file.split('/')[1]))
    expect([...fixFiles({ commits: [{ files }] }, selected).paths]).toEqual(retained)
  }
})

it('CI 选测 读取 Git 改名两端；缺失、空或不完整的状态清单回退全部单测', async () => {
  const repo = join(workspace, 'plan-git')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', args, { cwd: repo })
  git('init', '--quiet')
  const from = 'apps/api/src/features/ops/renamed.ts'
  const to = 'apps/api/src/features/departments/renamed\nfile.ts'
  await Promise.all(
    ['ops', 'departments'].map((id) =>
      mkdir(join(repo, 'apps/api/src/features', id), { recursive: true }),
    ),
  )
  await writeFile(join(repo, from), 'export {}\n')
  git('add', '--', from)
  git('-c', 'user.name=template-test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base')
  git('mv', '--', from, to)
  const diff = git('diff', '--cached', '--no-renames', '--name-status', '-z', 'HEAD', '--')
  const file = join(workspace, 'changed-files')
  const preview = async (path) => planTestScopes(await readChangesFile(path))
  expect(await preview(file)).toBeNull()
  const invalidInputs = ['', 'M\0apps/api/src/features/ops/logic.ts', 'D\0']
  await Promise.all(
    invalidInputs.map(async (invalid, index) => {
      const path = join(workspace, `invalid-changes-${index}`)
      await writeFile(path, invalid)
      expect(await preview(path)).toBeNull()
    }),
  )
  // 走工作流的真实入口，验证 Git 范围、NUL 清单与单测开关取自同一个差异。
  git(
    '-c',
    'user.name=template-test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'move',
  )
  const flags = execFileSync(process.execPath, ['scripts/verify/ci.mjs', file], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_DIR: join(repo, '.git'),
      GIT_WORK_TREE: repo,
      BASE_SHA: git('rev-parse', 'HEAD^').toString().trim(),
      HEAD_SHA: git('rev-parse', 'HEAD').toString().trim(),
    },
  })
  expect(flags).toContain('units=true')
  expect(await readFile(file)).toEqual(diff)
  expect((await preview(file)).modules).toEqual(['departments', 'ops'])
})

it.each(['redis', 'postgres'])('生产预设 %s 与两种存储、联网条件独立选择', (state) => {
  for (const storage of ['external', 'versitygw']) {
    for (const offline of [true, false]) {
      const preset = deployment({ state, storage, offline })
      expect(preset).toMatchObject({ state, storage, offline })
      const { volumes } = layout(preset)
      expect(volumes.includes('valkeydata')).toBe(state === 'redis')
      expect(volumes.includes('versitydata')).toBe(storage === 'versitygw')
    }
  }
})

it('拒绝未知预设，排除现场凭据和备份', () => {
  for (const option of ['state', 'storage']) {
    expect(() => deployment({ [option]: 'unknown' })).toThrow(/redis\|postgres/)
  }
  for (const file of [
    'scripts/deploy/deploy.env',
    'scripts/deploy/customer.pem',
    'scripts/deploy/storage/keys.json',
    'scripts/deploy/storage/customer.mjs',
    'scripts/deploy/storage/secret.sh',
    'scripts/deploy/images.tar',
    'docs/deployment-plan.md',
  ]) {
    expect(isProjectFile(file)).toBe(false)
  }
})

it('离线包保留独立部署目录并从包内读取预设', async () => {
  const bundle = join(workspace, 'offline-bundle')
  const site = join(workspace, 'offline-site')
  copyDeploymentFiles(bundle, { state: 'postgres', storage: 'versitygw', offline: true })
  for (const file of [
    'compose.yml',
    'init.sql',
    'storage/init.mjs',
    'workflow/compose.workflow.yml',
  ]) {
    expect(existsSync(join(bundle, 'deploy', file))).toBe(true)
  }
  expect(existsSync(join(bundle, 'deploy/compose.redis.yml'))).toBe(false)
  expect(await readFile(join(bundle, 'libs/excelize/LICENSES.md'), 'utf8')).toContain(
    'github.com/xuri/excelize/v2',
  )
  expect(await readFile(join(bundle, 'libs/typst/LICENSES.md'), 'utf8')).toContain(
    'SIL OPEN FONT LICENSE',
  )
  const licenses = await readFile(join(bundle, 'libs/csv/LICENSES.md'), 'utf8')
  const lock = await readFile(join(root, 'libs/csv/rust/Cargo.lock'), 'utf8')
  const crates = Array.from(
    lock.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"\r?\nsource = "registry\+/gm),
    ([, name, version]) => name + ' ' + version,
  )
  expect(crates).toEqual(['memchr 2.8.4', 'simdutf8 0.1.5'])
  for (const crate of crates) {
    expect(licenses).toContain(crate)
  }
  execFileSync(process.execPath, [join(bundle, 'scripts/deploy/manage.mjs'), 'init', site])
  const env = await readFile(join(site, 'deploy.env'), 'utf8')
  expect(env).toContain("STATE_PROVIDER='postgres'")
  expect(env).toContain("STORAGE_PROVIDER='versitygw'")
  expect(env).toContain("OFFLINE='true'")
})

it('部署向导保留既有目录，归档内容变化时拒绝导入与恢复', async () => {
  const dir = join(workspace, 'deployment-site')
  const run = (...args) =>
    execFileSync(process.execPath, [join(root, 'scripts/deploy/manage.mjs'), ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  run('init', dir, '--state', 'postgres', '--storage', 'versitygw', '--split')
  const original = await readFile(join(dir, 'deploy.env'), 'utf8')
  expect(original).not.toContain('VALKEY_PASSWORD')
  expect(original).toContain("API_ROLE='api'")
  expect(() => run('init', dir)).toThrow(/EEXIST/)
  expect(await readFile(join(dir, 'deploy.env'), 'utf8')).toBe(original)
  seal(dir)
  verify(dir)
  await writeFile(join(dir, 'runtime.env'), 'CHANGED=1\n')
  expect(() => run('load', dir)).toThrow(/SHA-256/)
  const copy = join(workspace, 'rejected-restore')
  expect(() => run('restore', copy, dir)).toThrow(/SHA-256/)
  expect(existsSync(copy)).toBe(false)
})
