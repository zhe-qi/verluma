import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { afterAll, beforeAll, expect, it } from 'vitest'

import { copyDeploymentFiles, seal, verify } from '../deploy/bundle.mjs'
import { projectedFiles, projectTemplateFile } from '../dev/template-project.ts'
import {
  describeTemplateFile,
  isContextEngineSource,
  isProjectFile,
  isTransferSource,
} from '../template/delivery.ts'
import { planTemplateMatrix, selectTemplateFiles } from '../template/modules.mjs'
import { fixFiles } from '../upgrade/upgrade-patch.ts'

const root = resolve(import.meta.dirname, '../..')
const fullModules = [
  'ai',
  'approvals',
  'context-engine',
  'csv',
  'departments',
  'enterprise-identity',
  'excelize',
  'exports',
  'external',
  'imports',
  'ops',
  'printing',
]
let workspace

function create(...args) {
  return execFileSync(
    process.execPath,
    [join(import.meta.dirname, '../template/create.ts'), 'create', ...args],
    { encoding: 'utf8' },
  )
}

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'verluma-presets-'))
})
afterAll(async () => {
  if (workspace) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 350 })
  }
})

it.each([
  [[], []],
  [['ai'], ['apps/api/src/features/users/ai.ts']],
  [
    ['departments'],
    [
      'apps/api/src/features/departments/service.ts',
      'libs/contract/src/domains/departments/admin.ts',
      'libs/db/src/schema/departments.comments.ts',
      'apps/admin/src/routes/_authenticated/system/departments.tsx',
    ],
  ],
])('按所选模块 %j 装配核心、约定目录与额外交付文件', (selected, expected) => {
  const core = [
    'apps/api/src/features/users/router.ts',
    'apps/api/src/shared/data-scope/sql.test.ts',
  ]
  const candidates = [
    'apps/api/src/features/users/ai.ts',
    'apps/api/src/features/departments/service.ts',
    'libs/contract/src/domains/departments/admin.ts',
    'libs/db/src/schema/departments.comments.ts',
    'apps/admin/src/routes/_authenticated/system/departments.tsx',
    'apps/api/src/features/departments/ai.ts',
    'libs/db/migrations/old/migration.sql',
    'apps/admin/src/routeTree.gen.ts',
    'apps/api/src/composition/routers.gen.ts',
    'libs/authz/cedar.schema.json',
    ...core,
  ]
  expect(selectTemplateFiles(candidates, new Set(selected))).toEqual([...core, ...expected])
})

it('运行配置示例随文件模块保留预算，不交付本机配置', async () => {
  const name = 'apps/api/config/runtime.example.json'
  expect(isProjectFile(name)).toBe(true)
  expect(isProjectFile('apps/api/config/.env.config.json')).toBe(false)
  const source = await readFile(join(root, name))
  const project = (modules) =>
    JSON.parse(projectTemplateFile(name, source, new Set(modules)).toString())
  expect(project([])).not.toHaveProperty('transfers')
  expect(project(['exports'])).toHaveProperty('transfers.budget.slotCost', 4)
})

it('绑定缺省实现常驻，安装实现随模块交付，动态生成入口一律在目标工程重建', () => {
  const admin = 'apps/admin/src/app/modules/'
  const extensions = 'libs/contract/src/extensions/'
  const core = [admin + 'printing.absent.ts', extensions + 'printing-audit.absent.ts']
  const installed = [admin + 'printing.installed.ts', extensions + 'printing-audit.installed.ts']
  const outputs = [admin + 'probe.gen.ts', extensions + 'new-audit.gen.ts']
  const files = [...core, ...installed, ...outputs]
  expect(selectTemplateFiles(files, new Set())).toEqual(core)
  expect(selectTemplateFiles(files, new Set(['printing']))).toEqual([...core, ...installed])
  for (const file of outputs) {
    expect(describeTemplateFile(file)).toEqual({ kind: 'registry', modules: [] })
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

it('只有上下文模块交付 Tantivy 的精确源码与锁文件，拒绝构建目录和旁路文件', async () => {
  const files = tantivySources.map((name) => tantivy + '/' + name)
  const ignores = await Promise.all(
    ['.gitignore', '.dockerignore'].map(async (path) => [path, await readFile(join(root, path))]),
  )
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
  for (const ids of [[], ['ai'], ['context-engine'], ['ai', 'context-engine']]) {
    const installed = ids.includes('context-engine')
    const selected = new Set(ids)
    expect(selectTemplateFiles(files, selected)).toEqual(installed ? files : [])
    for (const [path, source] of ignores) {
      const content = projectTemplateFile(path, source, selected)
      expect(content.toString().includes(tantivy + '/target/')).toBe(installed)
    }
  }
})

it(
  '知识库交付采用实际发现的 Rust、Python 源码与锁文件，排除本机私有产物',
  { tags: ['preset'] },
  async () => {
    const cwd = join(workspace, 'context-sources')
    create(
      '--out',
      cwd,
      '--without',
      fullModules.filter((name) => name !== 'context-engine').join(','),
    )
    const infra = 'apps/api/src/infra/context-engine'
    const sources = ['Cargo.toml', 'Cargo.lock', 'src/lib.rs', ...embeddingSources]
    await Promise.all(
      [
        ...sources.map((path) => join(infra, path)),
        ...tantivySources.map((path) => join(tantivy, path)),
      ].map(async (path) => {
        expect(existsSync(join(cwd, path))).toBe(true)
        const [created, original] = await Promise.all(
          [cwd, root].map((base) => readFile(join(base, path), 'utf8')),
        )
        expect(created).toBe(original)
      }),
    )
    const actual = await readdir(join(cwd, tantivy), { recursive: true })
    expect(actual.map((path) => path.replaceAll('\\', '/')).sort()).toEqual(
      ['src', ...tantivySources].sort(),
    )
    for (const path of [
      '.env',
      'target/release/lib.wasm',
      'weights.bin',
      'parser.py',
      'parser_test.py',
      'requirements.in',
      'requirements.lock',
      'parser_local.py',
      'notes.txt',
      'requirements-dev.lock',
    ]) {
      expect(isProjectFile(infra + '/' + path)).toBe(false)
      expect(existsSync(join(cwd, infra, path))).toBe(false)
    }
  },
)

it('共享的证据判断及其测试只随 AI 或上下文消费者交付', () => {
  const needs = [
    'apps/api/src/shared/context-needs.ts',
    'apps/api/src/shared/context-needs.test.ts',
  ]
  for (const ids of [[], ['context-engine'], ['ai'], ['context-engine', 'ai']]) {
    expect(selectTemplateFiles(needs, new Set(ids))).toEqual(ids.length ? needs : [])
  }
})

it('上下文端口随任一消费者交付，AI 步骤原文复核和个人记忆实现只随双模块交付', async () => {
  const provider = 'apps/api/src/shared/context-provider.ts'
  const shared = [
    'apps/admin/src/features/context-engine/step-evidence.tsx',
    'apps/admin/src/features/context-engine/step-evidence.browser.test.tsx',
    'apps/api/src/features/context-engine/ai.service.ts',
    'apps/api/src/features/context-engine/ai.repo.ts',
    'apps/api/src/features/context-engine/memory.test.ts',
    'apps/api/src/infra/context-engine/hindsight.ts',
    'apps/api/src/infra/context-engine/hindsight.test.ts',
    'libs/db/src/schema/context-engine-memory.ts',
    'libs/db/src/schema/context-engine-memory.comments.ts',
  ]
  const fragments = [
    ['apps/admin/src/app/modules/context-engine.absent.ts', 'StepEvidence', 'ai'],
    ['apps/admin/src/app/modules/context-engine.installed.ts', 'StepEvidence', 'ai'],
    ['apps/admin/src/app/modules/module-fallbacks.test.ts', 'StepEvidence', 'ai'],
    ['apps/admin/src/components/ui/empty.tsx', 'EmptyMedia', 'ai'],
    ['apps/api/src/features/ai/module.ts', 'step-evidence', 'context-engine'],
    ['apps/api/src/features/ai/module.ts', 'personalMemoryLayer', 'context-engine'],
    ['apps/api/src/features/ai/module.ts', 'memoryTasks', 'context-engine'],
    ['apps/api/src/features/ai/module.ts', 'context-engine-memory', 'context-engine'],
  ]
  const sources = await Promise.all(
    fragments.map(async ([file, name, consumer]) => [
      file,
      name,
      consumer,
      await readFile(join(root, file)),
    ]),
  )
  for (const ids of [[], ['context-engine'], ['ai'], ['context-engine', 'ai']]) {
    const selected = new Set(ids)
    expect(selectTemplateFiles([provider], selected)).toEqual(ids.length ? [provider] : [])
    expect(selectTemplateFiles(shared, selected)).toEqual(ids.length === 2 ? shared : [])
    for (const [file, name, consumer, source] of sources) {
      expect(projectedFiles).toContain(file)
      const projection = projectTemplateFile(file, source, selected)
      expect(projection.toString().includes(name)).toBe(selected.has(consumer))
    }
  }
})

it('上下文引擎独立于 AI 和部门，缺省绑定不保留运行账号、授权工具或页面', async () => {
  const files = [
    'apps/api/src/features/context-engine/service.ts',
    'apps/api/src/features/context-engine/tasks.ts',
    'apps/api/src/infra/context-engine/retrieval.ts',
    'apps/api/src/infra/context-engine/Cargo.toml',
    'apps/api/src/infra/context-engine/Cargo.lock',
    'apps/api/src/infra/context-engine/src/lib.rs',
    'libs/db/src/schema/context-engine.ts',
    'libs/db/src/schema/context-engine.comments.ts',
    'libs/db/src/context-engine/bind-roles.ts',
    'libs/db/src/context-engine/policy.ts',
    'libs/db/src/context-engine/vectors.ts',
    'libs/db/src/context-engine/sql/prerequisites.sql',
    'libs/db/src/context-engine/sql/constraints.sql',
    'libs/db/src/context-engine/sql/functions.sql',
    'libs/contract/src/domains/context-engine/permissions.ts',
    'apps/admin/src/app/modules/context-engine.installed.ts',
    'apps/admin/src/routes/_authenticated/context-engine.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.search.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.assessment.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.compare.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.evaluation.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.history.tsx',
  ]
  expect(new Set(selectTemplateFiles(files, new Set(['context-engine'])))).toEqual(new Set(files))
  expect(selectTemplateFiles(files, new Set(['ai', 'departments']))).toEqual([])
  const tools = ['ai.ts', 'ai.logic.ts', 'ai.test.ts'].map(
    (name) => 'apps/api/src/features/context-engine/' + name,
  )
  const dockerSource = await readFile(join(root, 'Dockerfile'))
  const dbPackage = 'libs/db/package.json'
  const dbSource = await readFile(join(root, dbPackage))
  for (const ids of [[], ['context-engine'], ['ai'], ['context-engine', 'ai']]) {
    const selected = new Set(ids)
    expect(selectTemplateFiles(tools, selected)).toEqual(ids.length === 2 ? tools : [])
    const docker = projectTemplateFile('Dockerfile', dockerSource, selected).toString()
    expect(docker.includes('context-builder')).toBe(selected.has('context-engine'))
    expect(docker.includes('--manifest-path tantivy/Cargo.toml')).toBe(
      selected.has('context-engine'),
    )
    expect(docker.includes('/app/bin/context-search')).toBe(selected.has('context-engine'))
    const { scripts } = JSON.parse(projectTemplateFile(dbPackage, dbSource, selected))
    for (const command of ['db:context:bind', 'db:context:vectors']) {
      expect(Object.hasOwn(scripts, command)).toBe(selected.has('context-engine'))
    }
  }
  const projections = [
    '.env.example',
    'apps/api/src/infra/env.ts',
    'libs/db/drizzle.config.ts',
    'libs/db/src/generate-baseline.ts',
    'apps/admin/messages/en.json',
    'apps/admin/messages/zh-CN.json',
  ]
  await Promise.all(
    projections.map(async (file) => {
      const source = await readFile(join(root, file))
      const marker = /CONTEXT_DATABASE_|contextPushOptions|contextLockdownSql|context_engine_/
      expect(projectTemplateFile(file, source, new Set(['context-engine'])).toString()).toMatch(
        marker,
      )
      expect(projectTemplateFile(file, source, new Set()).toString()).not.toMatch(marker)
    }),
  )
  for (const guide of ['docs/context-engine/docling.md', 'docs/context-engine/hindsight.md']) {
    expect(isContextEngineSource(guide)).toBe(false)
    expect(isProjectFile(guide)).toBe(false)
  }
  expect(isContextEngineSource('docs/context-engine/evaluation.md')).toBe(false)
  expect(isProjectFile('docs/context-engine/evaluation.md')).toBe(false)
})

it('仅 External 保留管理端发布、技能和交接，内置助手不携带外部授权入口', () => {
  const assets = [
    'apps/api/src/features/external/skills/dict-handoff/SKILL.md',
    'apps/api/src/features/external-dicts/external.ts',
    'apps/api/src/features/external-notices/external.ts',
    'apps/api/src/features/external-dicts/router.ts',
    'apps/api/src/features/external-notices/router.ts',
    'libs/contract/src/domains/external-dicts/admin.ts',
    'libs/contract/src/domains/external-notices/admin.ts',
    'apps/api/src/infra/external-config.ts',
    'apps/api/src/infra/external-oauth.ts',
    'libs/db/src/schema/external.ts',
    'apps/admin/src/app/modules/external.installed.ts',
    'apps/admin/src/app/modules/external-notices.installed.ts',
    'apps/admin/src/features/system/dicts/external-handoff.ts',
    'apps/admin/src/features/system/notices/external-handoff.ts',
    'apps/admin/src/app/modules/oauth.installed.ts',
    'apps/admin/e2e/external-handoff.spec.ts',
    'apps/admin/e2e/external-notice.spec.ts',
  ]
  expect(selectTemplateFiles(assets, new Set(['ai']))).toEqual([])
  expect(selectTemplateFiles(assets.filter(isProjectFile), new Set(['external']))).toEqual(assets)
})

it('新工程使用标准会话表，不携带升级回退表', () => {
  expect(isProjectFile('libs/db/src/schema/auth.ts')).toBe(true)
  expect(isProjectFile('libs/db/src/schema/legacy-sessions.ts')).toBe(false)
  expect(isProjectFile('libs/db/src/schema/legacy-sessions.comments.ts')).toBe(false)
})

it('企业身份服务、事件订阅及强制租户隔离随企业模块装配，无需安装部门模块', async () => {
  const files = [
    'apps/api/src/features/enterprise-identity/module.ts',
    'apps/api/src/features/enterprise-identity/router.ts',
    'apps/api/src/http/plugins/enterprise-events.plugin.ts',
    'apps/api/src/http/plugins/enterprise-events.plugin.test.ts',
    'apps/api/src/infra/enterprise-identity/config.ts',
    'apps/api/src/infra/enterprise-identity/credentials.ts',
    'apps/api/src/infra/enterprise-identity/directory.ts',
    'apps/api/src/infra/enterprise-identity/dingtalk-stream.ts',
    'apps/api/src/infra/enterprise-identity/dingtalk-stream.test.ts',
    'apps/api/src/infra/enterprise-identity/events.ts',
    'apps/api/src/infra/enterprise-identity/feishu-stream.ts',
    'apps/api/src/infra/enterprise-identity/feishu-frame.ts',
    'apps/api/src/infra/enterprise-identity/login.ts',
    'apps/api/src/infra/enterprise-identity/login-provider.ts',
    'apps/api/src/testing/enterprise-directory-fixture.ts',
    'apps/admin/src/app/modules/enterprise-identity.installed.ts',
    'apps/admin/src/features/auth/enterprise-identity/index.tsx',
    'apps/admin/src/features/system/enterprise-identity/access.test.ts',
    'apps/admin/src/routes/_authenticated/system/enterprise-identity.tsx',
    'libs/contract/src/domains/enterprise-identity/admin.ts',
    'libs/contract/src/domains/enterprise-identity/schema.ts',
    'libs/db/src/schema/enterprise-identity.ts',
  ]
  const source = await readFile(
    join(import.meta.dirname, '../../libs/db/src/sql/initial-guards.sql'),
  )
  for (const installed of [true, false]) {
    const selected = new Set(installed ? ['enterprise-identity'] : ['departments'])
    expect(selectTemplateFiles(files, selected)).toEqual(installed ? files : [])
    const labels = {
      nav_enterprise_identity: '企业身份',
      enterprise_identity_sync: '核对',
      enterprise_identity_login_managed: '企业登录',
    }
    const messages = projectTemplateFile(
      'apps/admin/messages/zh-CN.json',
      Buffer.from(JSON.stringify({ ...labels, nav_users: '用户' })),
      selected,
    )
    expect(JSON.parse(messages.toString())).toEqual({
      ...(installed ? labels : {}),
      nav_users: '用户',
    })
    const guards = projectTemplateFile(
      'libs/db/src/sql/initial-guards.sql',
      source,
      selected,
    ).toString()
    for (const table of [
      'enterprise_connectors',
      'enterprise_identities',
      'enterprise_sync_runs',
    ]) {
      expect(guards.includes(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`)).toBe(installed)
    }
    expect(guards).toContain('ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;')
  }
})

it('企业事件回调与知识库文档定位共用 saxes，独立表格不引入 XML 依赖', async () => {
  const path = 'apps/api/package.json'
  const source = await readFile(join(root, path))
  for (const ids of [
    [],
    ['enterprise-identity'],
    ['context-engine'],
    ['csv', 'excelize'],
    ['exports'],
    ['enterprise-identity', 'exports'],
  ]) {
    const manifest = projectTemplateFile(path, source, new Set(ids))
    const { dependencies } = JSON.parse(manifest.toString())
    expect('saxes' in dependencies).toBe(
      ids.includes('enterprise-identity') || ids.includes('context-engine'),
    )
    expect('string-width' in dependencies).toBe(false)
  }
})

it('企业管理端契约和业务集成测试仅在企业身份及部门都存在时交付', () => {
  const fixtures = [
    'apps/admin/e2e/enterprise-identity.spec.ts',
    'apps/api/src/features/enterprise-identity/service.test.ts',
    'libs/contract/src/contracts.test.ts',
  ]
  expect(selectTemplateFiles(fixtures, new Set(fullModules))).toHaveLength(fixtures.length)
  for (const omitted of ['enterprise-identity', 'departments']) {
    expect(
      selectTemplateFiles(fixtures, new Set(fullModules.filter((id) => id !== omitted))),
    ).toEqual([])
  }
})

it('开发终端的源码和安装测试不随产品交付', () => {
  expect(isProjectFile('libs/dev-console/src/main.rs')).toBe(false)
  expect(isProjectFile('libs/dev-console/tests/install.mjs')).toBe(false)
})

it('独立任务、评测和业务技能随内置助手装配', () => {
  const assets = [
    'apps/api/src/features/ai-runs/service.ts',
    'apps/api/src/shared/ai/crud.ts',
    'apps/api/src/shared/ai/relation.ts',
    'apps/api/src/features/ai/crud.test.ts',
    'apps/admin/src/features/ai/crud-page.browser.test.tsx',
    'apps/api/src/features/ai-disable/service.ts',
    'apps/admin/src/features/ai/use-form-run.ts',
    'apps/api/src/features/dicts/skills/dict-maintenance/SKILL.md',
    'apps/api/src/features/users/ai.test.ts',
    'apps/api/src/testing/ai-pilot/run.ts',
    'apps/admin/e2e/ai-dict-run.spec.ts',
  ]
  expect(selectTemplateFiles(assets, new Set())).toEqual([])
  expect(selectTemplateFiles(assets.filter(isProjectFile), new Set(['ai']))).toEqual(assets)
})

it('打印可单独交付，只向私有模板目录放行原生版式，不复制本机资源', () => {
  const files = [
    'libs/typst/src/index.ts',
    'libs/typst/LICENSES.md',
    'libs/typst/scripts/prepare.ts',
    'apps/api/src/features/printing/templates/dict-items.typ',
    'apps/api/src/features/printing/examples/check.py',
  ]
  expect(selectTemplateFiles(files.filter(isProjectFile), new Set(['printing']))).toEqual(files)
  expect(selectTemplateFiles(files, new Set(['imports', 'exports']))).toEqual([])
  for (const path of [
    'libs/typst/offline/linux-arm64/typst',
    'libs/typst/bin/private.ts',
    'libs/typst/private.json',
    'apps/api/src/features/printing/private.typ',
    'apps/api/src/features/printing/templates/backup/other.typ',
    'apps/api/src/features/printing/templates/local.json',
  ]) {
    expect(isProjectFile(path)).toBe(false)
  }
})

it('导入导出必须成对选择且显式选装表格，知识库可独立选择', () => {
  const preview = (...args) => create('--out', join(workspace, 'tables'), '--dry-run', ...args)
  expect(() => preview()).toThrow(/--tables/)
  expect(() => preview('--without', 'imports', '--tables', 'csv')).toThrow(/同时排除/)
  expect(() => preview('--tables', 'xlsx')).toThrow(/未知的表格组件/)
  expect(() => preview('--tables', 'csv', '--without', 'csv')).toThrow(/同时选择和排除/)
  for (const tables of ['', 'csv', 'excelize', 'csv,excelize']) {
    const args = tables ? ['--tables', tables] : []
    expect(preview('--preset', 'without-import-export', ...args)).toContain(
      '表格组件：' + (tables || '无'),
    )
  }
  for (const tables of ['csv', 'excelize', 'csv,excelize']) {
    expect(preview('--tables', tables)).toContain('表格组件：' + tables)
  }
})

it.each([[], ['csv'], ['excelize'], ['csv', 'excelize']].map((ids) => [ids]))(
  '表格组件 %j 独立裁剪构建、部署和许可证',
  async (ids) => {
    const selected = new Set(['context-engine', ...ids])
    const project = async (path) =>
      projectTemplateFile(path, await readFile(join(root, path)), selected).toString()
    const paths = [
      'Dockerfile',
      'apps/admin/Dockerfile',
      'package.json',
      'apps/api/package.json',
      '.github/workflows/ci.yml',
      'scripts/deploy/bundle.mjs',
      'docs/third-party-notices.md',
    ]
    for (const content of await Promise.all(paths.map(project))) {
      for (const id of ['csv', 'excelize']) {
        expect(content.includes('libs/' + id + '/') || content.includes('@verluma/' + id)).toBe(
          selected.has(id),
        )
      }
    }
    expect((await project('apps/api/vite.config.ts')).includes('csv.wasm')).toBe(
      selected.has('csv'),
    )
    const tests = ['csv', 'xlsx'].map(
      (name) => 'apps/api/src/infra/context-engine/' + name + '.component.test.ts',
    )
    expect(selectTemplateFiles(tests, selected)).toEqual(
      tests.filter((_, index) => selected.has(index === 0 ? 'csv' : 'excelize')),
    )
    expect(selectTemplateFiles(tests, new Set(ids))).toEqual([])
  },
)

it('知识库变更要准备源仓组件测试的资产，无组件的派生矩阵无需构建表格', async () => {
  const { ciChecks } = await import('../verify/ci.mjs')
  const changes = [{ path: 'apps/api/src/features/context-engine/service.ts', status: 'M' }]
  expect(ciChecks(changes, planTemplateMatrix(changes))).toMatchObject({
    buildNative: true,
    matrixNative: false,
  })
})

it('表格矩阵覆盖每个独立组件与无组件场景，中心的双引擎回归和旧解析器均按条件裁剪', async () => {
  const scenarios = planTemplateMatrix().scenarios.map(({ selected }) => selected)
  for (const id of ['csv', 'excelize']) {
    expect(scenarios).toContainEqual(['context-engine', id])
    expect(scenarios).toContainEqual([id, 'exports', 'imports'])
  }
  expect(scenarios).toContainEqual(['context-engine'])
  const test = 'apps/api/src/infra/spreadsheet.test.ts'
  expect(selectTemplateFiles([test], new Set(['csv', 'excelize', 'exports', 'imports']))).toEqual([
    test,
  ])
  for (const single of ['csv', 'excelize']) {
    expect(selectTemplateFiles([test], new Set([single, 'exports', 'imports']))).toEqual([])
  }
  const files = [
    'apps/api/src/features/context-engine/provisioning.files.test.ts',
    'apps/api/src/infra/context-engine/parse.test.ts',
  ]
  await Promise.all(
    files.map(async (file) => {
      expect(projectedFiles).toContain(file)
      const source = projectTemplateFile(
        file,
        await readFile(join(root, file)),
        new Set(['context-engine']),
      )
      expect(source.toString()).not.toMatch(
        /legacy-parser|parser\.py|VERLUMA_TEST_CONTEXT_PARSER_PYTHON|\/\/ endmodule/,
      )
      expect(source.toString()).toContain(
        file.endsWith('/parse.test.ts') ? 'import { locationFor }' : 'import { AuthzService }',
      )
    }),
  )
})

it('已跟踪与未跟踪的表格源码各归对应组件，裁剪与升级均剔除实验和编译产物', () => {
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
    expect(selectTemplateFiles(sources, selected)).toEqual(retained)
    expect([...fixFiles({ commits: [{ files }] }, selected).paths]).toEqual(retained)
  }
})

it('模板维护档案整体留在上游，交付和修复清单使用同一规则', () => {
  const history = ['README.md', 'evidence/files.tsv', 'evidence/plan.json', 'evidence/log.txt'].map(
    (name) => 'docs/audits/review/' + name,
  )
  history.push('docs/external-agent-plan.md')
  const guide = 'docs/ai-workflow.md'
  for (const modules of [[], fullModules]) {
    expect(
      selectTemplateFiles([...history, guide].filter(isProjectFile), new Set(modules)),
    ).toEqual([guide])
  }
  for (const path of history) {
    expect(describeTemplateFile(path)).toBeNull()
  }
  expect(describeTemplateFile(guide)).toMatchObject({ kind: 'source' })
})

it('跨域文件须同时满足目录归属、额外交付规则和测试依赖', () => {
  const capability = 'apps/api/src/features/departments/ai.ts'
  const fixture = 'apps/api/src/features/departments/user-authz-escalation.test.ts'
  const candidates = [capability, fixture]
  const select = (...modules) =>
    selectTemplateFiles(candidates, new Set(modules)).toSorted((a, b) => a.localeCompare(b, 'en'))
  expect(select('ai', 'exports', 'imports')).toEqual([])
  expect(select('departments', 'ai')).toEqual([capability])
  expect(select('departments', 'exports', 'imports')).toEqual([fixture])
  expect(select('departments', 'ai', 'exports', 'imports')).toEqual(candidates)
})

it('数据库核心、公告和并发测试始终交付，导入导出和 AI 的专属测试随模块安装', () => {
  const ai = ['apps/api/src/infra/ai/quota.test.ts', 'apps/api/src/testing/ai-quota-scripts.ts']
  const core = [
    'libs/db/src/db.test.ts',
    'apps/api/src/features/notifications/notice-visibility.test.ts',
    'apps/api/src/features/notices/remove-concurrency.test.ts',
    'apps/api/src/testing/postgres-lock.ts',
  ]
  const transfers = 'libs/db/src/transfer-jobs.test.ts'
  const database = 'libs/db/src/migrated-test-db.ts'
  const files = [...core, ...ai, database, transfers]
  expect(selectTemplateFiles(files, new Set())).toEqual(core)
  expect(selectTemplateFiles(files, new Set(['ai']))).toEqual([...core, ...ai])
  expect(selectTemplateFiles(files, new Set(['external']))).toEqual([...core, database])
  expect(selectTemplateFiles(files, new Set(['imports', 'exports']))).toEqual([
    ...core,
    database,
    transfers,
  ])
})

it('表格、审批撤回和摘要按实际消费者交付，升级补丁与新建工程一致', () => {
  const transfers = [
    'apps/api/src/shared/spreadsheet-formats.ts',
    'apps/api/src/testing/http-routers.ts',
  ]
  const withdrawn = 'apps/api/src/shared/approval-withdrawn.ts'
  const digest = 'apps/api/src/shared/json-digest.ts'
  const proposal = 'apps/api/src/shared/proposal-digest.ts'
  const files = [...transfers, withdrawn, digest, proposal]
  const changes = files.map((path) => ({ path, before: null, after: describeTemplateFile(path) }))
  for (const ids of [
    [],
    ['ai', 'departments'],
    ['external'],
    ['approvals'],
    ['exports', 'imports'],
    fullModules,
  ]) {
    const selected = new Set(ids)
    const proposals = selected.has('ai') || selected.has('external')
    const expected = new Set([
      ...(selected.has('exports') ? transfers : []),
      ...(selected.has('approvals') || selected.has('exports') ? [withdrawn] : []),
      ...(proposals || selected.has('exports') ? [digest] : []),
      ...(proposals ? [proposal] : []),
    ])
    expect(new Set(selectTemplateFiles(files, selected))).toEqual(expected)
    expect(fixFiles({ commits: [{ files: changes }] }, selected).paths).toEqual(expected)
  }
})

it('独立模块分别验收，跨域能力须在同一份派生工程验收', () => {
  const changes = [
    'apps/api/src/features/departments/service.ts',
    'apps/api/src/features/ops/router.ts',
    'apps/api/src/features/departments/ai.ts',
    'apps/api/src/features/ops/logic.ts',
  ]
  const plan = planTemplateMatrix(changes)
  expect(plan.mode).toBe('affected')
  expect(plan.scenarios.map(({ selected }) => selected)).toHaveLength(3)
  expect(plan.scenarios.map(({ selected }) => selected)).toEqual(
    expect.arrayContaining([['departments'], ['ops'], ['ai', 'departments']]),
  )
})

it('核心业务变更只验收最小核心并只运行核心测试', () => {
  const plan = planTemplateMatrix(['apps/api/src/features/users/router.ts'])
  expect(plan).toMatchObject({
    mode: 'affected',
    scenarios: [{ selected: [] }],
    testScopes: { core: true, modules: [] },
  })
})

it('模块随附文档时保留模块范围，纯文档改动跳过业务测试和装配', () => {
  const docs = ['README.md', 'docs/testing.md', 'apps/docs/content/docs/create-project.mdx']
  expect(planTemplateMatrix(docs)).toMatchObject({
    scenarios: [],
    testScopes: { core: false, modules: [] },
  })
  const changed = 'apps/api/src/features/ops/service.ts'
  expect(planTemplateMatrix([changed, ...docs])).toEqual(planTemplateMatrix([changed]))
})

it('修改导出模块时共同装配导入导出中心，业务测试只选择有改动的导出模块', () => {
  expect(planTemplateMatrix(['apps/api/src/features/exports/service.ts'])).toMatchObject({
    mode: 'affected',
    scenarios: [{ selected: ['csv', 'excelize', 'exports', 'imports'] }],
    testScopes: { core: false, modules: ['exports'] },
  })
})

it('新增模块与随之更新的注册表只触发该模块；既有清单或共享路径触发完整验收', () => {
  const manifest = 'apps/api/src/features/ops/module.ts'
  const registry = 'scripts/template/modules.gen.mjs'
  const plan = planTemplateMatrix([
    { status: 'A', path: manifest },
    { status: 'M', path: registry },
    { status: 'A', path: 'apps/api/src/features/ops/service.ts' },
  ])
  expect(plan.testScopes).toEqual({ core: false, modules: ['ops'] })
  expect(plan.mode).toBe('affected')
  expect(plan.scenarios.map(({ selected }) => selected)).toEqual([['ops']])
  for (const changes of [
    [],
    [manifest],
    [{ status: 'D', path: manifest }],
    [registry],
    ['scripts/deploy/selection.mjs'],
    ['scripts/deploy/compose/compose.yml'],
    ['apps/api/src/features/ops/router.ts', 'pnpm-lock.yaml'],
    ['unknown/path.txt'],
  ]) {
    expect(planTemplateMatrix(changes).mode).toBe('full')
  }
})

it('规划 CLI 读取 Git 改名两端；缺失、空或不完整的状态清单回退完整验收', async () => {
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
  const preview = (path = file) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(import.meta.dirname, '../template/verify-matrix.ts'),
          '--name-status0',
          path,
          '--plan',
        ],
        { encoding: 'utf8' },
      ),
    )
  expect(preview().mode).toBe('full')
  const invalidInputs = ['', 'M\0apps/api/src/features/ops/logic.ts', 'D\0']
  await Promise.all(
    invalidInputs.map(async (invalid, index) => {
      const path = join(workspace, `invalid-changes-${index}`)
      await writeFile(path, invalid)
      expect(preview(path).mode).toBe('full')
    }),
  )
  // 走工作流的真实入口，验证 Git 范围、NUL 清单与矩阵开关取自同一个差异。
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
  expect(flags).toContain('full=false')
  expect(await readFile(file)).toEqual(diff)
  const plan = preview()
  expect(plan.mode).toBe('affected')
  expect(plan.scenarios).toHaveLength(2)
  expect(plan.scenarios.map(({ selected }) => selected)).toEqual(
    expect.arrayContaining([['departments'], ['ops']]),
  )
})

it('预览无写入，拒绝源目录、嵌套目录和非空目标', async () => {
  const preview = join(workspace, 'preview')
  expect(create('--out', preview, '--dry-run', '--tables', 'csv')).toContain('full')
  expect(existsSync(preview)).toBe(false)
  for (const invalid of [root, join(root, 'nested-template')]) {
    expect(() => create('--out', invalid)).toThrow(/输出目录必须位于模板仓库之外/)
  }
  expect(() => create('--out', preview, '--without', 'unknown')).toThrow(/未知的可选模块/)
  const occupied = join(workspace, 'occupied')
  await mkdir(occupied)
  await writeFile(join(occupied, 'keep'), '用户文件')
  expect(() => create('--out', occupied)).toThrow(/目标目录非空/)
  expect(await readFile(join(occupied, 'keep'), 'utf8')).toBe('用户文件')
})

it.each(['redis', 'postgres'])('生产预设 %s 与两种存储、联网条件独立选择', (state) => {
  for (const storage of ['external', 'versitygw']) {
    for (const offline of [true, false]) {
      const plan = create(
        '--out',
        join(workspace, 'preview'),
        '--dry-run',
        '--tables',
        'csv',
        '--state',
        state,
        '--storage',
        storage,
        ...(offline ? ['--offline'] : []),
      )
      expect(plan).toContain(`${state} + ${storage}（${offline ? '离线' : '联网'}）`)
      expect(plan.includes('valkeydata')).toBe(state === 'redis')
      expect(plan.includes('versitydata')).toBe(storage === 'versitygw')
    }
  }
})

it('拒绝未知预设，排除现场凭据和备份', () => {
  for (const option of ['--state', '--storage']) {
    expect(() =>
      create(
        '--out',
        join(workspace, 'bad-deployment'),
        '--dry-run',
        '--tables',
        'csv',
        option,
        'unknown',
      ),
    ).toThrow(/redis\|postgres/)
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

it.each([
  [[], []],
  [['ops'], ['ops']],
  [['approvals'], ['approvals']],
  [['departments'], ['departments']],
  [['exports', 'imports'], ['transfers']],
  [
    ['approvals', 'exports', 'imports'],
    ['approvals', 'transfers', 'approved-export'],
  ],
  [fullModules, ['ops', 'departments', 'approvals', 'transfers', 'approved-export']],
])('部署验收始终保留核心，仅交付 %j 对应的扩展', async (ids, expected) => {
  const selected = new Set(ids)
  const base = 'apps/api/dev/deployment-check'
  const entry = base + '.mjs'
  const path = (name) => base + '/' + name + '.mjs'
  const candidates = ['ops', 'departments', 'approvals', 'transfers', 'approved-export'].map(path)
  const files = selectTemplateFiles([entry, ...candidates], selected)
  expect(new Set(files)).toEqual(new Set([entry, ...expected.map(path)]))
  const project = async (file) =>
    projectTemplateFile(file, await readFile(join(root, file)), selected).toString()
  expect(JSON.parse(await project('package.json')).scripts['deployment:check']).toBe(
    'node ' + entry,
  )
  expect((await project('apps/api/package.json')).includes('"fflate"')).toBe(
    ids.includes('exports'),
  )
  const source = await project(entry)
  expect(source).not.toContain('fflate')
  for (const file of candidates.slice(0, -1)) {
    expect(source.includes(file.slice('apps/api/dev/'.length))).toBe(files.includes(file))
  }
  const transfers = files.includes(path('transfers')) ? await project(path('transfers')) : ''
  expect(transfers.includes('approved-export.mjs')).toBe(expected.includes('approved-export'))
})

const presets = ['full', 'without-import-export']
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

it.each(presets)('%s 派生工程独立验收', { tags: ['preset'] }, async (preset) => {
  const cwd = join(workspace, preset)
  await mkdir(cwd)
  create(
    '--out',
    cwd,
    '--preset',
    preset,
    ...(preset === 'full'
      ? ['--tables', 'csv,excelize']
      : ['--state', 'postgres', '--storage', 'versitygw', '--offline']),
  )
  const deployment = JSON.parse(await readFile(join(cwd, 'scripts/deploy/preset.json'), 'utf8'))
  expect(deployment).toEqual({
    ...(preset === 'full'
      ? { state: 'redis', storage: 'external', offline: false }
      : { state: 'postgres', storage: 'versitygw', offline: true }),
    split: false,
    cluster: false,
  })
  for (const privatePath of [
    '.env',
    '.git',
    '.logs',
    '.vscode',
    'node_modules',
    'scripts/template',
    'scripts/tests',
  ]) {
    expect(existsSync(join(cwd, privatePath))).toBe(false)
  }
  const lock = JSON.parse(await readFile(join(cwd, 'verluma.lock'), 'utf8'))
  expect(lock.modules).toEqual(
    preset === 'full'
      ? fullModules
      : fullModules.filter((id) => !['csv', 'excelize', 'exports', 'imports'].includes(id)),
  )
  expect(lock.baselineTree).toBe(
    execFileSync('git', ['rev-parse', `${lock.baselineCommit}^{tree}`], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
  )
  const file = 'apps/api/src/shared/data-scope/sql.ts'
  const baseFile = execFileSync('git', ['show', `${lock.baselineCommit}:${file}`], { cwd: root })
  const result = execFileSync(
    'pnpm',
    ['verluma', 'diff', file, '--upstream', root, '--to', lock.baselineCommit],
    {
      cwd,
      encoding: 'utf8',
    },
  )
  expect(result).toContain(baseFile.equals(await readFile(join(cwd, file))) ? '无改动' : '仅本地改')
  expect(existsSync(join(cwd, '.env.example'))).toBe(true)
  for (const asset of [
    'apps/admin/public/images/login-glass.webp',
    'apps/api/src/features/dicts/skills/dict-maintenance/SKILL.md',
    'docs/third-party-notices.md',
    'scripts/dev/splinter.sql',
    'scripts/verify/ci.mjs',
    '.github/workflows/ci.yml',
    '.vite-hooks/pre-commit',
    'apps/api/vite.config.ts',
    '.gitleaksignore',
    'apps/admin/project.inlang/cache/plugins/xf4mth017lm1',
    'vite.config.ts',
    'scripts/deploy/manage.mjs',
    'scripts/deploy/compose/compose.yml',
    'scripts/deploy/storage/compose.storage.yml',
    'scripts/deploy/workflow/compose.workflow.yml',
    'apps/api/dev/deployment-check.mjs',
    'apps/api/dev/deployment-check/ops.mjs',
    'apps/api/dev/deployment-check/departments.mjs',
    'apps/api/dev/deployment-check/approvals.mjs',
  ]) {
    expect(existsSync(join(cwd, asset))).toBe(true)
  }
  // 使用派生工程自己的锁文件、依赖和工作目录。
  const slim = preset === 'without-import-export'
  for (const path of [
    'libs/excelize/bin',
    'libs/csv/dist',
    'libs/csv/rust/target',
    'libs/csv/experiment',
    'libs/csv/README.md',
    'libs/csv/load.md',
    'docs/excelize.md',
    'docs/csv.md',
  ]) {
    assert.ok(!existsSync(join(cwd, path)), path)
  }
  for (const path of [
    'libs/excelize/go/go.mod',
    'libs/excelize/go/go.sum',
    'libs/excelize/go/cmd/verluma-excelize/main.go',
    'libs/excelize/go/cmd/checked/main.go',
    'libs/excelize/go/internal/sharedstrings_test.go',
    'libs/excelize/go/internal/workbook_test.go',
    'libs/excelize/scripts/build.mjs',
    'libs/excelize/scripts/check.mjs',
    'libs/excelize/LICENSES.md',
    'libs/csv/LICENSES.md',
    'libs/csv/rust/Cargo.toml',
    'libs/csv/rust/Cargo.lock',
    'libs/csv/rust/src/lib.rs',
    'libs/csv/scripts/build.mjs',
    'apps/api/src/infra/spreadsheet.ts',
    'apps/api/src/infra/spreadsheet.test.ts',
    'apps/api/src/features/exports/transfer.integration.test.ts',
    'apps/api/dev/deployment-check/transfers.mjs',
    'apps/api/dev/deployment-check/approved-export.mjs',
  ]) {
    assert.equal(existsSync(join(cwd, path)), !slim, path)
  }
  execSync('pnpm install --frozen-lockfile', { cwd, stdio: 'inherit' })
  assert.ok(!existsSync(join(cwd, 'libs/typst/bin')))
  execSync('pnpm build:printing', {
    cwd,
    env: { ...process.env, TYPST_BIN_PATH: undefined, TYPST_FONT_DIR: undefined },
    stdio: 'inherit',
  })
  execSync('pnpm gen:check', { cwd, stdio: 'inherit' })
  if (!slim) {
    // 不能借用宿主的可执行文件、线程入口或 WASM。
    const env = { ...process.env, EXCELIZE_BIN_PATH: undefined, VERLUMA_CSV_ASSET_DIR: undefined }
    execSync('pnpm build:transfers', { cwd, env, stdio: 'inherit' })
    execSync(
      'pnpm test apps/api/src/infra/spreadsheet.test.ts apps/api/src/features/imports/service.test.ts apps/api/src/features/exports/service.test.ts',
      { cwd, env, stdio: 'inherit' },
    )
  }
  expect(execSync('pnpm rename my-app --dry-run', { cwd, encoding: 'utf8' })).toContain('将更新')
  expect(existsSync(join(cwd, 'scripts/dev/start.ts'))).toBe(true)
  expect(existsSync(join(cwd, 'scripts/dev/pty.py'))).toBe(true)
  const devPlan = JSON.parse(
    execSync(
      'pnpm exec vp run --parallel --no-cache --fail-if-no-match --filter=@verluma/api --filter=@verluma/admin --dry-run --json dev',
      { cwd, encoding: 'utf8' },
    ),
  )
  expect(Object.keys(devPlan.plan).toSorted()).toEqual(['apps/admin#dev', 'apps/api#dev'])
  for (const command of [
    'pnpm check:static',
    'node scripts/verify/agent-check.ts --guides-only',
    'pnpm --filter @verluma/db db:check-ddl',
    'pnpm --filter @verluma/authz authz:validate',
    'pnpm --filter @verluma/api build',
    'pnpm --filter @verluma/admin build',
  ]) {
    execSync(command, { cwd, stdio: 'inherit' })
  }
  for (const policy of ['baseline.cedar', 'templates.cedar']) {
    expect(existsSync(join(cwd, 'apps/api/dist/policies', policy))).toBe(true)
  }
  await Promise.all(
    ['csv-worker.mjs', 'csv.wasm'].map(async (asset) => {
      const dist = join(cwd, 'apps/api/dist/csv', asset)
      expect(existsSync(dist)).toBe(!slim)
      if (!slim) {
        assert.ok(
          (await readFile(dist)).equals(await readFile(join(cwd, 'libs/csv/dist', asset))),
          asset,
        )
      }
    }),
  )
  const lockfile = await readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8')
  if (slim) {
    await Promise.all(
      [
        'Dockerfile',
        'apps/admin/Dockerfile',
        'apps/api/vite.config.ts',
        '.github/workflows/ci.yml',
        'package.json',
        'apps/api/package.json',
        '.env.example',
        'scripts/deploy/README.md',
        'scripts/verify/test-impact.ts',
        'scripts/verify/verify.ts',
        'scripts/deploy/manage.mjs',
        'scripts/deploy/verify.mjs',
        'scripts/deploy/bundle.mjs',
        'docs/versions.md',
        '.gitignore',
        '.dockerignore',
        'docs/third-party-notices.md',
      ].map(async (file) => {
        assert.doesNotMatch(
          await readFile(join(cwd, file), 'utf8'),
          /(?:libs|@verluma)\/(?:csv|excelize)\b|from=rust-tools|golang:|setup-go|:transfers|VERLUMA_TRANSFER_BUDGET|VERLUMA_CSV_ASSET_DIR|EXCELIZE_BIN_PATH/,
        )
      }),
    )
    assert.doesNotMatch(lockfile, /(?:libs|@verluma)\/(?:csv|excelize)\b/)
  } else {
    assert.equal(lockfile, await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'))
  }
  if (process.env.VERLUMA_TEMPLATE_IMAGES === '1') {
    for (const [role, dockerfile] of [
      ['api', 'Dockerfile'],
      ['admin', 'apps/admin/Dockerfile'],
    ]) {
      const image = 'verluma-template-' + preset + '-' + role + ':ci'
      execFileSync('docker', ['build', '-t', image, '-f', dockerfile, '.'], {
        cwd,
        stdio: 'inherit',
      })
      if (role === 'api') {
        execFileSync(
          'docker',
          [
            'run',
            '--rm',
            '--network',
            'none',
            '--read-only',
            '--tmpfs',
            '/tmp:rw,noexec,nosuid,size=64m',
            '-w',
            '/tmp',
            image,
            'sh',
            '-ec',
            'test "$(id -u)" != 0 && test -w /tmp && node /app/apps/api/dist/printing-check.js && ' +
              (slim
                ? 'test ! -e /app/bin/verluma-excelize && test ! -e /app/apps/api/dist/csv && test ! -e /app/libs/csv'
                : 'test -x "$EXCELIZE_BIN_PATH" && test -r /app/libs/csv/LICENSES.md && test -s "$VERLUMA_CSV_ASSET_DIR/csv-worker.mjs" && test -s "$VERLUMA_CSV_ASSET_DIR/csv.wasm"'),
          ],
          { cwd, stdio: 'inherit' },
        )
      } else {
        execFileSync('docker', [
          'run',
          '--rm',
          '--network',
          'none',
          '--read-only',
          '--user',
          'nginx',
          '--entrypoint',
          'sh',
          image,
          '-ec',
          (slim ? 'test ! -e ' : 'test -r ') + '/usr/share/nginx/html/libs/csv/LICENSES.md',
        ])
      }
    }
  }
  const probe = `
    import {adminContract, ACTIONS} from './libs/contract/src/index.ts'
    import {createAppHatchetTasks} from './apps/api/src/composition/tasks.ts'
    console.log(JSON.stringify({modules:Object.keys(adminContract),permissions:Object.keys(ACTIONS),tasks:createAppHatchetTasks().map(task=>task.name)}))
  `
  const inspect = (dir) =>
    JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
        cwd: dir,
        encoding: 'utf8',
      }),
    )
  const full = inspect(root)
  const retained = inspect(cwd)
  expect(retained.modules).toEqual(
    full.modules.filter(
      (name) => !slim || !['csv', 'excelize', 'imports', 'exports'].includes(name),
    ),
  )
  expect(retained.permissions).toEqual(
    full.permissions.filter((name) => !slim || !/^(import|export):/.test(name)),
  )
  expect(retained.tasks).toEqual(
    full.tasks.filter((name) => !slim || !/^system\.(imports?|exports?)\./.test(name)),
  )
  for (const name of ['imports', 'exports']) {
    expect(existsSync(join(cwd, 'apps/api/src/features', name))).toBe(!slim)
  }
  if (!slim) {
    // 使用改名后的真实清单再次构建，防止把 Go 命令目录或 Cargo 产物当作品牌名改写。
    execSync('pnpm rename acme-cloud', { cwd, stdio: 'inherit' })
    execSync('pnpm build:transfers', { cwd, stdio: 'inherit' })
    execFileSync(process.execPath, ['libs/excelize/scripts/check.mjs'], {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'test', EXCELIZE_BIN_PATH: undefined },
    })
    return
  }

  // 用裁剪工程验证新增切片和改名，不再对未修改的完整工程重复加载注册表。
  const preview = execSync(
    'pnpm slice template-probe --group acceptance --label 验收示例 --wire --dry-run',
    { cwd, encoding: 'utf8' },
  )
  expect(preview).toContain('modules.gen.ts')
  expect(preview).not.toContain('tasks.gen.ts')
  expect(existsSync(join(cwd, 'apps/api/src/features/acceptance/template-probe'))).toBe(false)
  execSync('pnpm slice template-probe --group acceptance --label 验收示例 --wire', {
    cwd,
    stdio: 'inherit',
  })
  // 两个项目都依赖刚生成的契约，均不能沿用上一次静态检查的类型结果。
  const { plan } = JSON.parse(
    execSync('pnpm exec vp run --dry-run --json check:static:graph', { cwd, encoding: 'utf8' }),
  )
  for (const task of ['check:types', 'check:admin:types']) {
    expect(plan[task].steps[0].cache.status).not.toBe('hit')
  }
  const index = JSON.parse(
    execSync('pnpm context acceptance/template-probe --json', {
      cwd,
      encoding: 'utf8',
    }),
  )
  expect(index).toMatchObject({
    key: 'templateProbe',
    backend: 'apps/api/src/features/acceptance/template-probe',
    contract: 'libs/contract/src/domains/acceptance/template-probe',
    permissions: ['template-probe:transition'],
  })
  for (const command of [
    'pnpm gen:check',
    'pnpm check:static',
    'node scripts/verify/agent-check.ts --guides-only',
    'pnpm --filter @verluma/authz authz:validate',
  ]) {
    execSync(command, { cwd, stdio: 'inherit' })
  }
  // 单测与开发服务器可同时运行。重复编译相同文案不能让 Vite 刷新页面。
  const messageTimes = () =>
    Promise.all(
      ['messages.js', 'runtime.js'].map(async (file) => {
        const path = join(cwd, 'apps/admin/src/paraglide', file)
        return (await stat(path, { bigint: true })).mtimeNs
      }),
    )
  const before = await messageTimes()
  execSync('pnpm exec vp test run template-probe', { cwd, stdio: 'inherit' })
  expect(await messageTimes()).toEqual(before)
  const compareModules = (a, b) => a.localeCompare(b, 'en')
  expect(inspect(cwd).modules.toSorted(compareModules)).toEqual(
    [...retained.modules, 'templateProbe'].toSorted(compareModules),
  )
  execSync('pnpm rename my-app', { cwd, stdio: 'inherit' })
  execSync('pnpm format:check', { cwd, stdio: 'inherit' })
  execFileSync(process.execPath, ['libs/registry-plugin/src/cli.ts', '--check'], {
    cwd,
    stdio: 'inherit',
  })
})

it('只安装外部入口时排除未开放的查询及内置助手的选中名单交接', async () => {
  const embedded = 'apps/api/src/features/dicts/agent.ts'
  const shared = [
    ...['dict-health', 'notices', 'roles'].map(
      (domain) => `apps/api/src/features/${domain}/agent.ts`,
    ),
    'apps/api/src/features/notices/skills/notice-status/SKILL.md',
    'apps/api/src/features/notices/proposal.ts',
  ]
  const service = 'apps/api/src/features/proposals/service.ts'
  const files = [
    embedded,
    ...shared,
    service,
    'apps/api/src/features/roles/skills/role-members/SKILL.md',
  ]
  const content = await readFile(join(root, service))
  for (const ids of [[], ['ai'], ['external'], ['ai', 'external']]) {
    const selected = new Set(ids)
    const paths = selectTemplateFiles(files, selected)
    expect(paths).toEqual(
      selected.has('ai') ? files : selected.has('external') ? [...shared, service] : [],
    )
    if (!selected.size) {
      continue
    }
    const source = projectTemplateFile(service, content, selected).toString()
    expect(source).toContain('const trustedProposalSession')
    expect(source.includes('submitSelectionReview')).toBe(selected.has('ai'))
    expect(source.includes('lockSelectionActor')).toBe(selected.has('ai'))
    expect(source.includes('readSelectionProposal')).toBe(selected.has('ai'))
  }
})

it('共享代码只为实际安装的入口导出辅助函数和类型', async () => {
  const helpers = [
    ['apps/api/src/features/roles/agent.ts', 'missingMemberPermission', 'ai'],
    ['apps/api/src/shared/agent-query.ts', 'aiPaginationShape', 'ai'],
    ['apps/api/src/shared/agent-query.ts', 'PublishQuery', 'external'],
    ['apps/api/src/shared/principal-loader.ts', 'reauthorizeActor', 'exports'],
    ['apps/api/src/infra/audit.layer.ts', 'createAuditDrainBatch', 'enterprise-identity'],
    [
      'apps/admin/src/features/settings/two-factor-dialogs.tsx',
      'RecoveryCodes',
      'enterprise-identity',
    ],
  ]
  await Promise.all(
    helpers.map(async ([path, name, consumer]) => {
      const content = await readFile(join(root, path))
      for (const ids of [
        [],
        ['ai'],
        ['external'],
        ['ai', 'external'],
        ['exports', 'imports'],
        fullModules,
      ]) {
        const source = projectTemplateFile(path, content, new Set(ids)).toString()
        const exported = source
          .split('\n')
          .some((line) => line.startsWith('export ') && line.split(/\W+/).includes(name))
        expect(exported).toBe(ids.includes(consumer))
        expect(source).toContain(name)
      }
    }),
  )
})

it('共享查询、提案账本及管理台入口只随至少一个消费者交付', () => {
  const files = [
    'apps/api/src/features/dict-health/agent.ts',
    'apps/api/src/features/notices/skills/notice-status/SKILL.md',
    'apps/api/src/features/notices/proposal.ts',
    'apps/api/src/shared/agent-query.ts',
    'apps/api/src/features/proposals/service.ts',
    'apps/admin/src/app/modules/proposals.installed.ts',
    'apps/admin/src/features/proposals/review.tsx',
    'libs/contract/src/domains/proposals/admin.ts',
    'libs/db/src/schema/proposals.ts',
  ]
  const changes = files.map((path) => ({ path, before: null, after: describeTemplateFile(path) }))
  for (const ids of [[], ['exports', 'imports'], ['ai'], ['external'], ['external', 'ai']]) {
    const selected = selectTemplateFiles(files, new Set(ids))
    const patch = fixFiles({ commits: [{ files: changes }] }, new Set(ids))
    expect([...patch.paths]).toEqual(selected)
    expect(selected).toEqual(ids.includes('ai') || ids.includes('external') ? files : [])
  }
})
