import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

import { projectedFiles, projectTemplateFile } from '../dev/template-project.ts'
import { trustReport } from '../dev/toolchain.ts'
import { readUnitSummary } from '../dev/verify-report.ts'
import { selectTemplateFiles } from './modules.mjs'

const root = resolve(import.meta.dirname, '../..')
function run(script, ...args) {
  return JSON.parse(
    execFileSync(process.execPath, ['scripts/dev/' + script + '.ts', ...args, '--json'], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
}
const plan = (...files) => run('verify', '--plan', ...files)

it('按文件解释交付、夹具和实际验证计划，解释模式不会执行检查', () => {
  const files = [
    'apps/api/src/features/users/ai.ts',
    'apps/api/src/features/ai/service.test.ts',
    'apps/api/src/shared/notice-visibility.ts',
    'apps/admin/src/features/system/dicts/index.tsx',
    'apps/admin/src/features/system/notices/notice-form-dialog.tsx',
    'apps/admin/src/features/system/notifications/notification-bell.tsx',
    'apps/admin/src/routeTree.gen.ts',
    'docs/ai-workflow.md',
  ]
  const report = run('verify', '--explain', '--scripts', ...files)
  expect(report).toMatchObject({
    status: 'planned',
    completed: 0,
    executions: [],
    unitResults: null,
  })
  expect(report.steps).toEqual(plan('--scripts', ...files).steps)
  const [user, ai, visibility, dicts, notices, notifications, routes, guide] = report.explanations
  expect(user).toMatchObject({
    domains: ['ai', 'users'],
    delivery: { owners: ['ai'] },
    rerun: ['pnpm', 'verify', '--scripts', files[0]],
  })
  expect(ai.delivery).toMatchObject({
    fixtures: ['departments', 'exports'],
    required: ['ai', 'departments', 'exports', 'imports'],
  })
  expect(visibility.unitScope).toBe('scoped')
  expect(visibility.extraTests).toContain('apps/api/src/features/notices/notices-inbox.test.ts')
  expect(dicts.e2e).toEqual(
    expect.arrayContaining([
      'e2e/dict-item-interactions.spec.ts',
      'e2e/dict-type-keyboard.spec.ts',
    ]),
  )
  expect(notices.e2e).toContain('e2e/notice-rich-text.spec.ts')
  expect(notifications.e2e).toContain('e2e/notification-inbox.spec.ts')
  expect(routes.delivery.kind).toBe('routes')
  expect(guide.delivery.projected).toBe(true)
})

it('真实依赖对照只读，不改变执行计划或把未记录测试列为漏项', () => {
  const path = 'apps/api/src/features/imports/logic.ts'
  const result = run('verify', path, '--compare-tests')
  expect(result).toMatchObject({
    status: 'planned',
    completed: 0,
    executions: [],
    unitResults: null,
  })
  expect(result.steps).toEqual(plan(path).steps)
  expect(result.extraTests).toContain('apps/api/src/features/imports/service.test.ts')
  const { discovered, planned, recorded, static: related } = result.comparison
  expect(discovered).toBeGreaterThan(planned)
  expect(planned).toBe(3)
  for (const source of [recorded, related]) {
    expect(source.unconditional + source.matches).toBeLessThanOrEqual(discovered)
    expect(source.comparableInPlan).toBeLessThanOrEqual(planned)
    expect(source.comparableInPlan).toBe(
      source.matches - source.outsidePlan.length + source.onlyInPlan.length,
    )
    expect(source.outsidePlan).not.toContain('apps/api/src/features/imports/service.test.ts')
  }
  expect(run('verify', 'docs/security.md', '--compare-tests').comparison).toBeNull()
})

it('跨领域的设置、复验和导航改动保留专用浏览器用例', () => {
  expect(plan('apps/admin/src/features/system/audit-logs/index.tsx').steps.flat()).toEqual(
    expect.arrayContaining(['e2e/detail-navigation.spec.ts', 'e2e/list-navigation.spec.ts']),
  )
  const result = plan(
    'apps/admin/src/features/settings/two-factor-dialogs.tsx',
    'apps/admin/src/stores/auth-store.ts',
  )
  expect(result.steps.flat()).toEqual(
    expect.arrayContaining([
      'src/features/settings/settings-modal.browser.test.tsx',
      'src/features/auth/step-up-dialog.browser.test.tsx',
      'e2e/settings.spec.ts',
    ]),
  )
  expect(
    plan(
      'apps/admin/src/components/editor-dialog.tsx',
      'apps/admin/src/hooks/use-row-highlight.ts',
      'apps/admin/src/hooks/use-linked-detail-drawer.ts',
    ).steps.flat(),
  ).toEqual(
    expect.arrayContaining([
      'e2e/editor-dialog.spec.ts',
      'e2e/list-navigation.spec.ts',
      'e2e/detail-navigation.spec.ts',
    ]),
  )
})

it('无效参数、路径或基线在 stdout 留下可解析的失败阶段', () => {
  for (const [phase, ...args] of [
    ['arguments', '--unknown'],
    ['paths', '../package.json'],
    ['git', '--changed', '--base', 'bad..ref..invalid'],
  ]) {
    const result = spawnSync(process.execPath, ['scripts/dev/verify.ts', '--json', ...args], {
      cwd: root,
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'failed',
      phase,
      completed: 0,
      executions: [],
    })
    expect(result.stderr).not.toBe('')
  }
})

it('复跑清单包括加载失败的文件，环境线索只给出跳过文件中的变量名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-unit-report-'))
  const file = join(dir, 'report.json')
  const skipped = 'apps/api/src/features/approvals/engine.integration.test.ts'
  try {
    expect(readUnitSummary(file)).toBeNull()
    await writeFile(
      file,
      JSON.stringify({
        numPassedTests: 0,
        numFailedTests: 1,
        numPendingTests: 1,
        testResults: [
          { name: join(root, 'load.test.ts'), status: 'failed', assertionResults: [] },
          {
            name: join(root, 'unit.test.ts'),
            status: 'failed',
            assertionResults: [{ status: 'failed', failureMessages: ['sensitive detail'] }],
          },
          {
            name: join(root, skipped),
            status: 'passed',
            assertionResults: [{ status: 'pending' }],
          },
        ],
      }),
    )
    expect(readUnitSummary(file)).toEqual({
      files: 3,
      passed: 0,
      failed: 1,
      skipped: 1,
      failedFiles: ['load.test.ts', 'unit.test.ts'],
      skippedFiles: [skipped],
      environmentHints: [
        {
          file: skipped,
          variables: ['VERLUMA_TEST_APPROVAL_DATABASE_URL', 'VERLUMA_TEST_APPROVAL_HATCHET_TOKEN'],
        },
      ],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('工具链报告核对精确版本，只保留依赖来源主机', () => {
  const report = run('context', '--toolchain')
  expect(report.node).toBe(process.version)
  expect(report.lockSha256).toMatch(/^[a-f0-9]{64}$/)
  expect(report.tools.typescript.name).toBe('typescript')
  expect(
    trustReport(
      ['@scope/pkg@1.0.0', '@scope/pkg@1.1.0'],
      [
        {
          optionalDependencies: {
            pkg: {
              from: '@scope/pkg',
              version: '1.0.0',
              resolved: 'https://user:secret@registry.example/path?t=secret',
            },
          },
        },
      ],
    ),
  ).toEqual([
    { spec: '@scope/pkg@1.0.0', locked: true, hosts: ['registry.example'] },
    { spec: '@scope/pkg@1.1.0', locked: false, hosts: [] },
  ])
})

it('相同模块清单再次投影时，已交付的内容逐字节不变', () => {
  for (const path of [...projectedFiles, 'pnpm-workspace.yaml']) {
    const original = readFileSync(join(root, path))
    for (const ids of [
      [],
      ['ai'],
      ['approvals'],
      ['imports', 'exports'],
      ['ai', 'approvals', 'departments', 'exports', 'imports', 'ops'],
    ]) {
      const selected = new Set(ids)
      const first = projectTemplateFile(path, original, selected)
      expect(projectTemplateFile(path, first, selected).equals(first)).toBe(true)
    }
  }
})

it('领域索引包含权限、真实测试与共用任务中心，支持路由键', () => {
  const users = run('context', 'users')
  expect(users.permissions).toContain('user:write')
  expect(users.tests).toContain('apps/api/src/features/users/service.test.ts')
  expect(users.extraTests).toContain('apps/api/src/features/crud-query-cost.test.ts')
  expect(users.guides).toContain('apps/admin/AGENTS.md')
  expect(users.skills).toContain('optimize-query')
  expect(users.versions.node).toBe(process.version)
  const index = run('context')
  expect(index.find((entry) => entry.id === 'imports').frontend).toContain(
    'apps/admin/src/features/system/exports',
  )
  expect(run('context', 'auditLogs').domain).toBe('audit-logs')
  expect(() => run('context', 'missing-domain')).toThrow(/未找到该领域/)
})

it('计划按纯逻辑、契约和前端入口选择测试，文档变更仅运行指引检查', () => {
  expect(plan('docs/ai-workflow.md')).toMatchObject({
    steps: [['agent:check']],
    completed: 0,
    status: 'planned',
  })
  const logic = plan('apps/api/src/features/params/logic.ts')
  expect(logic.steps).toContainEqual([
    'test',
    'apps/api/src/features/params/logic.property.test.ts',
    'apps/api/src/features/params/logic.test.ts',
  ])
  const permissions = plan('libs/contract/src/domains/users/permissions.ts')
  expect(permissions.steps.flat()).toEqual(
    expect.arrayContaining([
      'authz:validate',
      'libs/contract/src/contracts.test.ts',
      'apps/api/src/contract-consistency.test.ts',
      'apps/api/src/features/users/service.test.ts',
    ]),
  )
  expect(plan('apps/admin/src/features/system/users/index.tsx').steps.flat()).toEqual(
    expect.arrayContaining(['e2e/smoke.spec.ts', 'e2e/user-email.spec.ts']),
  )
  const page = plan('apps/admin/src/features/system/roles/index.tsx')
  expect(page.steps.flat()).toContain('e2e/roles.spec.ts')
  expect(() => plan('apps')).toThrow(/无效项目文件/)
  expect(() => plan('../package.json')).toThrow(/无效项目文件/)
})

it('合并路径时保留独立验证，未归属的代码回退全量，升级与改名各有专测', () => {
  const health = 'libs/runtime/src/health.ts'
  const users = 'apps/api/src/features/users/logic.ts'
  for (const files of [
    [health, users],
    [users, health],
  ]) {
    expect(plan(...files).steps.find(([cmd]) => cmd === 'test')).toEqual(
      expect.arrayContaining([
        'libs/runtime/src/health.test.ts',
        'apps/api/src/features/users/logic.test.ts',
      ]),
    )
  }
  const unknown = plan(users, 'apps/api/src/server.ts')
  expect(unknown.steps).toContainEqual(['test'])
  expect(unknown.fallbackPaths).toEqual(['apps/api/src/server.ts'])
  const tooling = plan('scripts/dev/upgrade-patch.ts', 'scripts/codegen/rename.ts')
  expect(tooling.steps.flat()).toEqual(
    expect.arrayContaining([
      'scripts/template/upgrade.test.mjs',
      'scripts/template/verluma.test.mjs',
    ]),
  )
  const userRepo = plan('apps/api/src/features/users/repo.ts')
  expect(userRepo.steps.flat()).toContain('apps/api/src/features/crud-query-cost.test.ts')
})

it('变更计划读取暂存、工作区、删除和未跟踪文件，不受空格影响', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'verluma-verify-plan-'))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const preview = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(root, 'scripts/dev/verify.ts'), '--changed', '--plan', '--json'],
        { cwd, encoding: 'utf8' },
      ),
    )
  try {
    git('init', '-q')
    await writeFile(join(cwd, 'remove.md'), 'old')
    await writeFile(join(cwd, 'edit.md'), 'old')
    git('add', '.')
    expect(preview().changes.map((change) => change.status)).toEqual(['A', 'A'])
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
    expect(preview().steps).toEqual([])
    await rm(join(cwd, 'remove.md'))
    await writeFile(join(cwd, 'edit.md'), 'staged')
    git('add', 'edit.md')
    await writeFile(join(cwd, 'edit.md'), 'final')
    await writeFile(join(cwd, 'new file.md'), 'new')
    expect(preview().changes).toEqual([
      { path: 'edit.md', status: 'M' },
      { path: 'new file.md', status: 'A' },
      { path: 'remove.md', status: 'D' },
    ])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('跨领域 AI 扩展与装配变更不能只检查业务目录', () => {
  const contribution = 'apps/api/src/features/users/ai.repo.ts'
  const ai = plan(contribution)
  expect(ai.domains).toEqual(expect.arrayContaining(['ai', 'users']))
  const suite = 'apps/api/src/features/ai/service.test.ts'
  expect(ai.steps.flat()).toContain(suite)
  for (const other of [
    'apps/admin/src/features/ai/approval.ts',
    'apps/api/src/features/ai/logic.ts',
  ]) {
    expect(plan(contribution, other).steps.flat()).toContain(suite)
  }
  const assembly = plan('apps/api/src/features/ai/module.ts')
  expect(assembly.steps.flat()).toEqual(
    expect.arrayContaining(['test:scope', 'template:check', 'scripts/template/verify-matrix.ts']),
  )
})

it('裁剪技能、指引和包依赖时保留开发工具和非 catalog 配置', async () => {
  const selected = new Set()
  const project = async (file) =>
    projectTemplateFile(file, await readFile(join(root, file)), selected).toString()
  expect(
    selectTemplateFiles(
      ['.agents/skills/extend-ai-capability/SKILL.md', '.agents/skills/debug-runtime/SKILL.md'],
      selected,
    ),
  ).toEqual(['.agents/skills/debug-runtime/SKILL.md'])
  expect(await project('docs/ai-workflow.md')).not.toMatch(/extend-ai-capability|pnpm ai:eval/)
  expect(await project('README.md')).not.toContain('**AI 助手**')
  const scripts = JSON.parse(await project('package.json')).scripts
  expect(scripts['agent:eval']).toBeTruthy()
  expect(scripts['trial:pg']).toBeUndefined()
  expect(scripts['ai:eval']).toBeUndefined()
  expect(JSON.parse(await project('apps/admin/package.json')).dependencies).not.toHaveProperty(
    '@xyflow/react',
  )
  const workspace = await readFile(join(root, 'pnpm-workspace.yaml'))
  expect(projectTemplateFile('pnpm-workspace.yaml', workspace, selected).toString()).not.toContain(
    '@vercel/oidc@',
  )
  expect(
    projectTemplateFile('pnpm-workspace.yaml', workspace, new Set(['ai'])).toString(),
  ).toContain('@vercel/oidc@')
  const yaml = 'catalog:\n  ai: 1\noverrides:\n  ai: 2\n'
  expect(projectTemplateFile('pnpm-workspace.yaml', Buffer.from(yaml), selected).toString()).toBe(
    'catalog:\noverrides:\n  ai: 2\n',
  )
})

it('任务评测区分人工干预、未知用量和缺失任务，拒绝无证据结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-agent-eval-'))
  const file = join(dir, 'runs.json')
  try {
    const row = {
      task: 'filter',
      passed: true,
      attempts: 1,
      tokens: null,
      interventions: 0,
      misses: [],
      evidence: '回归通过',
    }
    await writeFile(
      file,
      JSON.stringify([row, { ...row, task: 'scope', interventions: 1, tokens: 120 }]),
    )
    expect(run('agent-eval', '--report', file)).toMatchObject({
      runs: 2,
      passRate: 1,
      firstPassRate: 0.5,
      meanTokens: 120,
      missingTasks: ['crud', 'job', 'slim'],
    })
    await writeFile(
      file,
      JSON.stringify([
        row,
        row,
        row,
        row,
        { ...row, task: 'job', passed: false, misses: ['任务未注册'] },
      ]),
    )
    expect(run('agent-eval', '--report', file)).toMatchObject({
      passRate: 0.8,
      coveredTaskPassRate: 0.5,
      lowestTaskPassRate: 0,
      byTask: [
        { task: 'filter', runs: 4, firstPassRate: 1 },
        { task: 'job', runs: 1, passRate: 0 },
      ],
    })
    await writeFile(file, JSON.stringify([{ ...row, evidence: '' }]))
    expect(() => run('agent-eval', '--report', file)).toThrow(/验收证据/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('验收摘要拒绝计划、失败冒充通过、重复变体和环境漂移，保留人工独立判定', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-evidence-'))
  const file = join(dir, 'verify.json')
  const before = join(dir, 'before.json')
  const after = join(dir, 'after.json')
  const capture = () => run('agent-eval', '--task', 'filter', '--variant', 'v1', '--artifact', file)
  const compare = () => run('agent-eval', '--baseline', before, '--report', after)
  const report = {
    status: 'passed',
    steps: [['test', 'example.test.ts']],
    executions: [{ exitCode: 0, signal: null, durationMs: 21 }],
    completed: 1,
    unitResults: { files: 1, passed: 10, failed: 0, skipped: 0, failedFiles: [], skippedFiles: [] },
  }
  try {
    await writeFile(
      file,
      JSON.stringify({ ...report, status: 'planned', completed: 0, executions: [] }),
    )
    expect(capture).toThrow(/实际执行/)
    await writeFile(file, JSON.stringify({ ...report, completed: 0 }))
    expect(capture).toThrow(/不一致/)
    await writeFile(
      file,
      JSON.stringify({ ...report, unitResults: { ...report.unitResults, skipped: 1 } }),
    )
    const partial = capture()
    expect(partial.verification).toBe('incomplete')
    await writeFile(file, JSON.stringify({ ...report, raw: 'sensitive detail' }))
    const receipt = capture()
    expect(receipt).toMatchObject({
      task: 'filter',
      variant: 'v1',
      verification: 'passed',
      checks: 1,
      durationMs: 21,
    })
    expect(JSON.stringify(receipt)).not.toContain('sensitive detail')
    const row = {
      task: 'filter',
      passed: true,
      attempts: 1,
      tokens: null,
      interventions: 0,
      misses: [],
      evidence: '独立断言',
      receipt,
    }
    await writeFile(
      before,
      JSON.stringify([
        { ...row, receipt: partial, passed: false, attempts: 2, misses: ['未执行'] },
      ]),
    )
    await writeFile(after, JSON.stringify([row]))
    expect(compare().comparison).toMatchObject({
      pairs: 1,
      improved: 1,
      regressed: 0,
      changes: [{ attemptsDelta: -1 }],
    })
    await writeFile(after, JSON.stringify([{ ...row, receipt: partial }]))
    expect(() => run('agent-eval', '--report', after)).toThrow(/冲突/)
    expect(compare).toThrow(/冲突/)
    await writeFile(after, JSON.stringify([row, row]))
    expect(compare).toThrow(/重复测量/)
    await writeFile(
      after,
      JSON.stringify([
        {
          ...row,
          receipt: { ...receipt, environment: { ...receipt.environment, lock: 'a'.repeat(64) } },
        },
      ]),
    )
    expect(compare).toThrow(/不能直接比较/)
    await writeFile(file, JSON.stringify({ ...report, steps: [[]] }))
    expect(capture).toThrow(/实际执行/)
    await writeFile(
      file,
      JSON.stringify({ ...report, unitResults: { ...report.unitResults, passed: -1 } }),
    )
    expect(capture).toThrow(/实际执行/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
