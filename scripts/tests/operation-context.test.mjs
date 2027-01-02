import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it } from 'vitest'

import { syncRegistries } from '@verluma/registry-plugin'

import { readOperation } from '../context/operation-context.ts'
import { anyOfModules, generatedFileKind, requiredModules } from '../template/modules.mjs'

const root = resolve(import.meta.dirname, '../..')
const cli = join(root, 'scripts/context/context.ts')
const context = (cwd, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--json'], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
const query = (name, selector) => context(root, name, '--operation', selector).operation
const lineAt = (file, line) => readFileSync(join(root, file), 'utf8').split('\n')[line - 1]
const features = 'apps/api/src/features/'

it('用户授角通过契约、作用域路由和实际服务声明追到跨域测试，区分文本线索和直接调用', () => {
  const op = query('users', 'assignRoles')
  expect(op).toMatchObject({
    status: 'resolved',
    id: 'admin.users.assignRoles',
    access: { permission: 'user:write', stepUp: 'required' },
    audit: { action: 'user:assign-roles', resourceType: 'user' },
    contractRoute: { method: 'PATCH', path: '/users/{id}/roles', openApi: false },
    rpc: { method: 'POST', path: '/api/rpc/admin/users/assignRoles' },
    service: { file: features + 'users/service.ts', symbol: 'assignUserRoles' },
    verifyPlan: 'pnpm run verify --plan --json ' + features + 'users/service.ts',
  })
  expect(op.declaredErrors).toContainEqual({ code: 'STEP_UP_REQUIRED', status: 403 })
  expect(op.schemaHints.output).toMatchObject([
    { exports: ['UserWriteResultSchema'], type: 'union' },
  ])
  expect(op.schemaHints.output[0].fields).toBeNull()
  for (const { file, line } of [op.contract, op.router, op.service]) {
    expect(lineAt(file, line)).toMatch(/assign(?:User)?Roles/)
  }
  const roles = op.directCalls.find(({ file }) => file === features + 'roles/service.test.ts')
  expect(roles.lines.length).toBeGreaterThanOrEqual(2)
  for (const line of roles.lines) {
    expect(lineAt(roles.file, line)).toContain('assignUserRoles(')
  }
  expect(op.directCalls.some(({ file }) => file.startsWith('apps/admin/'))).toBe(false)
  expect(op.frontendTextHints.map(({ file }) => file)).toEqual(
    expect.arrayContaining([
      'apps/admin/src/features/system/users/assign-roles-dialog.tsx',
      'apps/admin/src/features/auth/step-up-dialog.browser.test.tsx',
      'apps/admin/e2e/table-actions.spec.ts',
    ]),
  )
})

it('用户列表能找出其他领域的服务直接调用', () => {
  const op = query('users', 'list')
  expect(op).toMatchObject({ status: 'resolved', service: { symbol: 'listUsers' } })
  expect(op.directCalls.map(({ file }) => file)).toContain(features + 'roles/agent.ts')
})

it('公告发布区分契约声明和当前服务调用链中的校验、写入与提交后操作线索', () => {
  const op = query('notices', 'publish')
  expect(op).toMatchObject({
    status: 'resolved',
    id: 'admin.notices.publish',
    access: { permission: 'notice:write' },
    audit: { resourceType: 'notice', action: 'notice:publish' },
    service: { symbol: 'publishNotice' },
    transitionHints: [
      {
        repo: { symbol: 'publishNoticeAtomicRepo' },
        from: ['draft'],
        to: 'published',
        basis: 'table',
      },
    ],
    schemaHints: {
      input: [
        {
          exports: ['PublishNoticeInputSchema'],
          fields: ['id', 'expectedVersion'],
          required: ['id', 'expectedVersion'],
        },
      ],
      output: [
        { exports: ['NoticeSchema'], fields: expect.arrayContaining(['status', 'publishedAt']) },
      ],
    },
  })
  expect(op.directCalls.map(({ file }) => file)).toContain(
    features + 'notifications/notice-visibility.test.ts',
  )
  expect(op.declaredErrors).toEqual(
    expect.arrayContaining([
      { code: 'NOT_FOUND', status: 404 },
      { code: 'STATE_TRANSITION_CONFLICT', status: 409 },
      { code: 'UNPROCESSABLE_ENTITY', status: 422 },
    ]),
  )
  expect(op.declaredErrors.map(({ code }) => code)).toContain('OPTIMISTIC_LOCK_CONFLICT')
  for (const [kind, symbol, pattern] of [
    [
      'guard',
      'publishNoticeForActor',
      /requiresApproval\('notice\.publish'\).*UNPROCESSABLE_ENTITY/,
    ],
    [
      'guard',
      'publishNoticeForActor',
      /draft\.status !== 'draft'.*STATE_TRANSITION_CONFLICT.*'published'/,
    ],
    ['repo', 'publishNoticeForActor', /publishNoticeAtomicRepo/],
    ['audit', 'publishNoticeForActor', /notice:publish/],
    ['transaction', 'withNoticeWriter', /db\.withTransaction/],
    ['guard', 'schedulePublishBroadcast', /Option\.isNone\(maybeHub\)/],
    ['afterCommit', 'schedulePublishBroadcast', /invalidateNoticeSummaries/],
    ['afterCommit', 'schedulePublishBroadcast', /maybeHub\.value\.publishNotice/],
    ['event', 'noticePublishedEvent', /'notice\.published'/],
  ]) {
    const hit = op.sourceHints.find((hint) => hint.kind === kind && pattern.test(hint.text))
    expect(hit).toMatchObject({ file: op.service.file, symbol })
    expect(lineAt(hit.file, hit.line)).toContain(hit.text.split('(')[0])
  }
  expect(op.sourceHints.map(({ symbol }) => symbol)).not.toContain('prepareNoticeApproval')
  expect(op.sourceHints.some(({ text }) => text.includes('revokeNoticeAtomicRepo'))).toBe(false)
  expect(op.transitionHints).toHaveLength(1)
  const [{ repo, call }] = op.transitionHints
  expect(lineAt(call.file, call.line)).toContain(repo.symbol + '(')
  expect(lineAt(repo.file, repo.line)).toContain('const ' + repo.symbol)
})

it('仅关联可定位的写入，资源的两个确认入口可共享同一仓储声明', () => {
  for (const selector of ['admin.confirmUpload', 'client.confirmUpload']) {
    const op = query('resources', selector)
    expect(op.transitionHints).toMatchObject([
      { repo: { symbol: 'confirmResourceUploadAtomicRepo' }, from: ['pending'], to: 'uploaded' },
    ])
  }
  expect(query('notices', 'list').transitionHints).toEqual([])
  const op = query('exports', 'cancel')
  expect(op.transitionHints).toMatchObject([
    {
      repo: { symbol: 'stopExportRepo' },
      from: ['pending', 'running'],
      to: 'failed',
      basis: 'predicate',
    },
  ])
  expect(op.sourceHints.some((h) => h.kind === 'guard' && h.text.includes('cancelled'))).toBe(true)
})

it('仓储定义行与 MCP 不符时保留原服务线索，拒绝按名称归因', async () => {
  const domain = context(root, 'notices')
  const transitions = domain.stateTransitions
  transitions.writes.forEach((write) => write.repo.line++)
  const op = await readOperation(domain, 'revoke', transitions)
  expect(op).toMatchObject({
    status: 'partial',
    reason: expect.stringContaining('revokeNoticeAtomicRepo'),
    transitionHints: null,
    sourceHints: expect.any(Array),
    service: { symbol: 'revokeNotice' },
  })
})

it('同名操作拒绝猜测作用域，指定公开端时只跟随该端的路由', () => {
  expect(() => query('params', 'list')).toThrow(/admin\.list、public\.list/)
  const op = query('params', 'public.list')
  expect(op).toMatchObject({
    id: 'public.params.list',
    access: { auth: 'public' },
    audit: null,
    contractRoute: { openApi: true },
    service: { symbol: 'listPublicParams' },
    schemaHints: { input: [{ type: 'optional', fields: ['limit', 'cursor'], required: [] }] },
  })
  expect(op.declaredErrors.map(({ code }) => code)).not.toContain('UNAUTHORIZED')
  expect(query('params', 'public.startup').schemaHints.input).toEqual([])
  expect(() => query('users', 'nonexistent')).toThrow(/未找到操作/)
  expect(() => context(root, '--operation', 'assignRoles')).toThrow(/用法/)
})

it('独立 HTTP 插件提供入口提示，不推断 oRPC 契约', () => {
  const op = query('printing', 'dictItems')
  expect(op).toMatchObject({
    status: 'unsupported',
    module: features + 'printing/module.ts',
    httpPluginHints: ['apps/api/src/http/plugins/printing.plugin.ts'],
  })
  expect(op).not.toHaveProperty('rpc')
})

it('路由无法定位时保留契约事实和输入默认值对应的必填项，源码线索为未知', async () => {
  const domain = context(root, 'notices')
  const op = await readOperation({ ...domain, backend: features + 'missing' }, 'create')
  expect(op).toMatchObject({
    status: 'partial',
    id: 'admin.notices.create',
    contractRoute: { successStatus: 201 },
    schemaHints: { input: [{ required: ['title', 'content'] }] },
    sourceHints: null,
  })
  expect(op.declaredErrors).toContainEqual({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  expect(op).not.toHaveProperty('directCalls')
})

it('裁剪工程不返回缺席模块，缺少注册表时保留领域上下文且不写盘', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-operation-'))
  try {
    const contract = 'libs/contract/src/domains/users'
    for (const dir of [
      contract,
      features + 'users',
      'apps/api/src/http/plugins',
      'libs/db/src/schema',
    ]) {
      mkdirSync(join(cwd, dir), { recursive: true })
    }
    const scopes = 'libs/contract/src/scopes.ts'
    copyFileSync(join(root, scopes), join(cwd, scopes))
    for (const file of [
      contract + '/admin.ts',
      contract + '/schema.ts',
      features + 'users/router.ts',
    ]) {
      writeFileSync(join(cwd, file), "throw new Error('不应执行')\n")
    }
    expect(context(cwd, 'users')).not.toHaveProperty('operation')
    expect(() => context(cwd, 'printing', '--operation', 'dictItems')).toThrow(/未找到该领域/)
    expect(context(cwd, 'users', '--operation', 'assignRoles')).toMatchObject({
      domain: 'users',
      operation: { status: 'partial', reason: expect.stringContaining('gen:check') },
    })
    const partial = spawnSync(process.execPath, [cli, '--manifest', '--json'], {
      cwd,
      encoding: 'utf8',
    })
    expect(partial.status).toBe(1)
    expect(JSON.parse(partial.stdout)).toMatchObject({
      schemaVersion: 1,
      status: 'partial',
      domains: [{ domain: 'users' }],
      operations: null,
      driftedFiles: expect.arrayContaining(['libs/contract/src/domains.gen.ts']),
    })
    expect(existsSync(join(cwd, 'libs/contract/src/domains.gen.ts'))).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

it('清单稳定复用领域、操作、权限和状态契约，线索不含源码和本机环境', () => {
  const read = (value) =>
    execFileSync(process.execPath, [cli, '--manifest', '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: value },
    })
  const raw = read('local-secret-for-test')
  expect(read('different-secret')).toBe(raw)
  expect(raw).not.toContain('local-secret-for-test')
  expect(raw).not.toContain(root)
  expect(raw).not.toMatch(/"(?:text|predicate|versions|body|default|examples|sourceHints)":/)
  const app = JSON.parse(raw)
  expect(app).toMatchObject({ schemaVersion: 1, status: 'resolved', issues: [], driftedFiles: [] })
  expect(app.domains).toMatchObject(context(root))
  expect(app.modules).toContainEqual(
    expect.objectContaining({
      id: 'a2a',
      dependencies: ['exports', 'dicts'],
      capabilities: ['httpPlugins'],
    }),
  )
  expect(app.permissions).toContainEqual({ key: 'notice:write', mutating: true })
  expect(app.pages).toContainEqual(
    expect.objectContaining({ domain: 'users', pathname: '/system/users' }),
  )
  const domain = app.domains.find((d) => d.domain === 'notices')
  const detail = context(root, 'notices', '--operation', 'publish')
  expect(domain.extraTests).toEqual(detail.extraTests)
  expect(domain.stateTransitions.rows).toEqual(detail.stateTransitions.rows)
  expect(domain.sideEffects.status).toBe('unknown')
  expect(domain.sideEffects.source.hints).toContainEqual({
    kind: 'afterCommit',
    line: detail.operation.sourceHints.find((h) => h.kind === 'afterCommit').line,
  })
  const op = app.operations.find((op) => op.id === 'admin.notices.publish')
  for (const key of [
    'id',
    'access',
    'audit',
    'contractRoute',
    'rpc',
    'declaredErrors',
    'schemaHints',
  ]) {
    expect(op[key]).toEqual(detail.operation[key])
  }
  expect(app.operations.some((op) => op.domain === 'printing')).toBe(false)
  expect(
    app.operations.filter((op) => op.domain === 'params' && op.name === 'list').map((op) => op.id),
  ).toEqual(['admin.params.list', 'public.params.list'])
  expect(new Set(app.operations.map((op) => op.id)).size).toBe(app.operations.length)
  for (const args of [['users'], ['--operation', 'list'], ['--toolchain'], ['--transitions']]) {
    expect(() => context(root, '--manifest', ...args)).toThrow(/用法/)
  }
})

it('用核心模块夹具验证清单，清单只加载派生工程的契约，服务源码不执行', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-manifest-'))
  try {
    const sources = globSync(
      [
        'apps/api/src/features/**/*.ts',
        'apps/api/src/http/plugins/*.module.ts',
        'apps/admin/src/app/modules/*.ts',
        'libs/contract/src/**/*.ts',
        'libs/contract/package.json',
        'scripts/context/*.ts',
        'scripts/dev/toolchain.ts',
        'scripts/verify/test-impact.ts',
        'scripts/effect-script.ts',
        'libs/registry-plugin/src/source.ts',
      ],
      { cwd: root },
    ).map((p) => p.replaceAll('\\', '/'))
    for (const file of sources) {
      if (generatedFileKind(file) || requiredModules(file).length || anyOfModules(file).length) {
        continue
      }
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      copyFileSync(join(root, file), join(cwd, file))
    }
    mkdirSync(join(cwd, 'libs/db/src/schema'), { recursive: true })
    for (const dir of ['node_modules', 'libs/contract/node_modules']) {
      symlinkSync(join(root, dir), join(cwd, dir), 'junction')
    }
    const service = join(cwd, features, 'users/service.ts')
    writeFileSync(service, "throw new Error('禁止执行'); audit.record('secret-canary')\n")
    await syncRegistries({ rootDir: cwd })
    const run = () =>
      spawnSync(process.execPath, ['scripts/context/context.ts', '--manifest', '--json'], {
        cwd,
        encoding: 'utf8',
      })
    const result = run()
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const app = JSON.parse(result.stdout)
    expect(app.status).toBe('resolved')
    expect(result.stdout).not.toContain('secret-canary')
    expect(app.pages).toEqual([])
    expect(app.modules.map((m) => m.id)).not.toContain('printing')
    expect(app.domains.some((d) => ['ai', 'exports', 'proposals', 'printing'].includes(d.id))).toBe(
      false,
    )
    expect(app.operations.some((op) => op.id === 'admin.users.assignRoles')).toBe(true)
    expect(app.operations.some((op) => op.domain === 'exports')).toBe(false)
    expect(app.permissions.some((p) => p.key.startsWith('export:'))).toBe(false)
    expect(
      readFileSync(join(cwd, 'apps/admin/src/app/modules/proposals.gen.ts'), 'utf8'),
    ).toContain('proposals.absent.ts')
    writeFileSync(service, 'const broken = (')
    const partial = run()
    expect(partial.status).toBe(1)
    expect(JSON.parse(partial.stdout)).toMatchObject({
      status: 'partial',
      operations: expect.any(Array),
      domains: expect.arrayContaining([
        expect.objectContaining({
          domain: 'users',
          sideEffects: {
            status: 'unknown',
            source: { file: features + 'users/service.ts', hints: null },
          },
        }),
      ]),
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
