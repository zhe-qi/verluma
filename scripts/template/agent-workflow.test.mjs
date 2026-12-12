import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

import { projectTemplateFile } from '../dev/template-project.ts'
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

it('领域索引包含权限、真实测试与共用任务中心，支持路由键', () => {
  const users = run('context', 'users')
  expect(users.permissions).toContain('user:write')
  expect(users.tests).toContain('apps/api/src/features/users/service.test.ts')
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
  const page = plan('apps/admin/src/features/system/roles/index.tsx')
  expect(page.steps.flat()).toContain('e2e/roles.spec.ts')
  expect(() => plan('apps')).toThrow(/无效项目文件/)
  expect(() => plan('../package.json')).toThrow(/无效项目文件/)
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
  const ai = plan('apps/api/src/features/users/ai.repo.ts')
  expect(ai.domains).toEqual(expect.arrayContaining(['ai', 'users']))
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
  expect(scripts['ai:eval']).toBeUndefined()
  expect(JSON.parse(await project('apps/admin/package.json')).dependencies).not.toHaveProperty(
    '@xyflow/react',
  )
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
    await writeFile(file, JSON.stringify([{ ...row, evidence: '' }]))
    expect(() => run('agent-eval', '--report', file)).toThrow(/验收证据/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
