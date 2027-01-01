import { execFile, type ExecFileException } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, matchesGlob } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCli } from './cli.ts'
import {
  readApplicationIndex,
  readDomainIndex,
  RegistryValidationError,
  syncRegistries,
  templateOutputPaths,
  templateSourcePaths,
  validatePlannedSlice,
} from './generate.ts'
import { verlumaRegistryPlugin } from './vite-plugin.ts'

const scopesPath = 'libs/contract/src/scopes.ts'
const domainsPath = 'libs/contract/src/domains'
const featuresPath = 'apps/api/src/features'
const domainsOutput = 'libs/contract/src/domains.gen.ts'
const routersOutput = 'apps/api/src/composition/routers.gen.ts'
const tasksOutput = 'apps/api/src/composition/tasks.gen.ts'
const aiCapabilitiesOutput = 'apps/api/src/composition/ai-capabilities.gen.ts'
const aiNavigationOutput = 'apps/admin/src/features/ai/navigation.gen.ts'
const skillSource = [
  '---',
  'name: order-lookup',
  'description: 核对订单状态',
  'metadata:',
  '  verluma-status: enabled',
  '  verluma-requires: findOrder queryUsers',
  '---',
  '按订单编号查询。',
].join('\n')
const outputPaths = [
  domainsOutput,
  routersOutput,
  tasksOutput,
  aiCapabilitiesOutput,
  'libs/db/src/schema/schema.gen.ts',
  'libs/db/src/comments.gen.ts',
  'libs/contract/src/permissions.gen.ts',
  'apps/api/src/composition/modules.gen.ts',
  'apps/api/src/composition/scope-strategy.gen.ts',
  'apps/api/src/composition/scope-mode.gen.ts',
  'apps/api/src/composition/table-components.gen.ts',
]
const outputPathsWithAi = [...outputPaths.slice(0, 4), aiNavigationOutput, ...outputPaths.slice(4)]
const scopeSource = [
  'export const SCOPE_DEFINITIONS = {',
  "  admin: { label: '管理端' },",
  "  client: { label: '客户端' },",
  "  public: { label: '公开端' },",
  '} as const',
].join('\n')

let rootDir: string

async function addFile(path: string, content = '') {
  const target = join(rootDir, path)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
}

function addProvider(provider: 'ai' | 'external') {
  return addFile(
    `${featuresPath}/${provider}/module.ts`,
    `export const moduleManifest = { id: '${provider}', registry: { provider: '${provider}' } }`,
  )
}

function addBinding(path: string) {
  return Promise.all([addFile(path + '.installed.ts'), addFile(path + '.absent.ts')])
}

function read(path: string) {
  return readFile(join(rootDir, path), 'utf8')
}

function addSlice(relPath: string, scopes: readonly string[], featureFiles = ['router.ts']) {
  return Promise.all([
    ...['schema.ts', ...scopes.map((scope) => scope + '.ts')].map((file) =>
      addFile(domainsPath + '/' + relPath + '/' + file),
    ),
    ...featureFiles.map((file) => addFile(featuresPath + '/' + relPath + '/' + file)),
  ])
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'verluma-registry-'))
  await Promise.all([
    addFile(scopesPath, scopeSource),
    mkdir(join(rootDir, 'libs/db/src/schema'), { recursive: true }),
    mkdir(join(rootDir, 'apps/api/src/http/plugins'), { recursive: true }),
    mkdir(join(rootDir, domainsPath), { recursive: true }),
    mkdir(join(rootDir, featuresPath), { recursive: true }),
  ])
})

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true })
})

describe('注册表同步', () => {
  it('按路径聚合平铺与分组切片，保留声明顺序并注册任务和 AI 能力', async () => {
    await Promise.all([
      addSlice('audit-logs', ['admin'], ['router.ts', 'tasks.ts', 'ai.ts']),
      addSlice(
        'acceptance/template-probe',
        ['client', 'admin'],
        ['router.ts', 'tasks.ts', 'ai.ts'],
      ),
      addSlice('accounts', ['public']),
      addProvider('ai'),
      addFile(featuresPath + '/maintenance/cleanup/ai.ts'),
    ])

    await expect(syncRegistries({ rootDir })).resolves.toEqual({
      ok: true,
      changedFiles: outputPathsWithAi,
      driftedFiles: [],
      files: outputPathsWithAi,
    })
    const [domains, routers, tasks, aiCapabilities] = await Promise.all([
      read(domainsOutput),
      read(routersOutput),
      read(tasksOutput),
      read(aiCapabilitiesOutput),
    ])
    for (const output of [domains, routers, tasks, aiCapabilities]) {
      expect(output).toMatch(/^\/\/ 此文件由 @verluma\/registry-plugin 自动生成，请勿手动修改。\n/)
    }
    expect(domains).toContain(
      "import { contract as templateProbe_admin } from './domains/acceptance/template-probe/admin.ts'",
    )
    expect(domains).toContain("export * from './domains/acceptance/template-probe/schema.ts'")
    expect(domains).toContain(
      [
        'export type AdminContract = {',
        '  templateProbe: typeof templateProbe_admin,',
        '  auditLogs: typeof auditLogs_admin,',
        '}',
        'export const adminContract: AdminContract = {',
        '  templateProbe: templateProbe_admin,',
        '  auditLogs: auditLogs_admin,',
        '}',
      ].join('\n'),
    )
    expect(domains).toMatch(/export const clientContract[\s\S]*export const publicContract/)
    expect(domains).toContain('export const CONTRACT_ROUTERS = {')
    expect(routers).toMatch(
      /adminRouter as templateProbe_adminRouter,[\s\S]*clientRouter as templateProbe_clientRouter,[\s\S]*from '#features\/acceptance\/template-probe\/router'/,
    )
    expect(routers).toContain(
      'const publicImpl = implement(publicContract).$context<AppRouterContext>()',
    )
    expect(routers).toContain('templateProbe: templateProbe_clientRouter')
    expect(routers).toContain('satisfies Record<ContractScope, Router<AppRouterContext>>')
    expect(tasks).toContain(
      "import { createTasks as create_templateProbe_tasks } from '#features/acceptance/template-probe/tasks'",
    )
    expect(tasks).toMatch(
      /\[\s*\.\.\.create_templateProbe_tasks\(\),\s*\.\.\.create_auditLogs_tasks\(\)/,
    )
    expect(tasks).not.toContain('accounts')
    expect(aiCapabilities).toContain(
      [
        "import { createAiCapabilities as create_templateProbe_aiCapabilities } from '#features/acceptance/template-probe/ai'",
        "import { createAiCapabilities as create_auditLogs_aiCapabilities } from '#features/audit-logs/ai'",
        "import { createAiCapabilities as create_cleanup_aiCapabilities } from '#features/maintenance/cleanup/ai'",
        '',
        'export function createFeatureAiCapabilities() {',
        '  return [',
        '    create_templateProbe_aiCapabilities(),',
        '    create_auditLogs_aiCapabilities(),',
        '    create_cleanup_aiCapabilities(),',
        '  ] as const',
        '}',
      ].join('\n'),
    )
  })

  it('生成空作用域、空任务集合，未安装 AI 时不生成其注册表', async () => {
    await addSlice('audit-logs', ['admin'])

    await syncRegistries({ rootDir })

    const [domains, routers, tasks] = await Promise.all([
      read(domainsOutput),
      read(routersOutput),
      read(tasksOutput),
    ])
    expect(domains).toContain('export type ClientContract = {}')
    expect(domains).toContain('export const clientContract: ClientContract = {}')
    expect(routers).toContain('client: clientImpl.router({})')
    expect(routers).toContain('public: publicImpl.router({})')
    expect(tasks).toContain('return [] as const')
    expect(tasks).not.toContain('import ')
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('领域索引保留分组路径，忽略缺少依赖的模块，不执行模块源码', async () => {
    await Promise.all([
      addSlice('sales/order-note', ['admin'], ['router.ts', 'logic.test.ts']),
      addFile(
        domainsPath + '/sales/order-note/permissions.ts',
        "export const permissions = {'order-note:read': {}}",
      ),
      addFile('apps/admin/src/features/sales/order-note/index.tsx'),
      addFile('apps/admin/src/features/sales/others/index.tsx'),
      addFile('apps/admin/src/routes/_authenticated/sales/order-note.tsx'),
      addSlice('documents', ['admin']),
      addFile(
        featuresPath + '/documents/module.ts',
        "throw new Error('禁止执行'); export const moduleManifest = { id: 'documents', deps: ['missing'] }",
      ),
    ])
    expect(await readDomainIndex(rootDir)).toMatchObject([
      {
        key: 'orderNote',
        domain: 'sales/order-note',
        frontend: ['apps/admin/src/features/sales/order-note'],
        selectionGlobs: [
          'apps/admin/src/features/sales/order-note/**',
          'apps/admin/src/features/system/sales/order-note/**',
          'apps/admin/src/routes/**/sales/order-note.tsx',
        ],
        permissions: ['order-note:read'],
        routes: ['apps/admin/src/routes/_authenticated/sales/order-note.tsx'],
        tests: [featuresPath + '/sales/order-note/logic.test.ts'],
      },
    ])
  })

  it('领域索引按声明匹配已删除的页面、路由和跨域文件，展示目录不扩大选测', async () => {
    const context = 'apps/admin/src/features/context-engine'
    await Promise.all([
      addFile(context + '/step-evidence.tsx'),
      addFile(context + '/reader-catalog.tsx'),
      addSlice('context-engine', ['admin']),
      addFile(
        featuresPath + '/ai/module.ts',
        `export const moduleManifest = { id: 'ai', files: [
          'apps/api/src/features/ai/**',
          'apps/admin/src/features/ai/**',
          '${context}/step-evidence*.tsx',
          'apps/admin/src/routes/_authenticated/ai-agent.tsx',
          'apps/admin/src/components/ui/{bubble,item}.tsx',
        ] }`,
      ),
      addFile(
        featuresPath + '/imports/module.ts',
        "export const moduleManifest = { id: 'imports', registry: { adminFeature: 'exports' } }",
      ),
    ])
    const index = await readDomainIndex(rootDir)
    const owners = (path: string) =>
      index
        .filter(({ selectionGlobs }) => selectionGlobs.some((glob) => matchesGlob(path, glob)))
        .map(({ id }) => id)
    expect(index.find(({ id }) => id === 'ai')?.frontend).toEqual([context])
    expect(owners(context + '/step-evidence.browser.test.tsx')).toEqual(['ai', 'context-engine'])
    expect(owners(context + '/reader-catalog.tsx')).toEqual(['context-engine'])
    expect(owners('apps/admin/src/components/ui/bubble.tsx')).toEqual(['ai'])
    expect(owners('apps/admin/src/routes/_authenticated/ai-agent.tsx')).toEqual(['ai'])
    expect(owners('apps/admin/src/routes/_authenticated/system/exports.tsx')).toEqual(['imports'])
    expect(owners('apps/admin/src/features/system/exports/old.tsx')).toEqual(['imports'])
    expect(owners('apps/admin/src/features/imports/old.tsx')).toEqual([])
    expect(owners(featuresPath + '/ai/service.ts')).toEqual([])
  })

  it('仅过期的 AI 产物也应报漂移，写入时保留非生成文件', async () => {
    await addSlice('orders', ['admin'])
    await syncRegistries({ rootDir })
    const generated = await read(routersOutput)
    await addFile(aiCapabilitiesOutput, generated)
    await addFile(aiNavigationOutput, generated)
    await expect(syncRegistries({ rootDir, check: true })).resolves.toMatchObject({
      ok: false,
      driftedFiles: [aiCapabilitiesOutput, aiNavigationOutput],
    })
    expect(await read(aiCapabilitiesOutput)).toBe(generated)
    await addFile(aiNavigationOutput, '// 本地文件')
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await read(aiNavigationOutput)).toBe('// 本地文件')
  })

  it('仅注册无路由功能目录中的任务', async () => {
    await addFile(featuresPath + '/maintenance/cleanup/tasks.ts')

    await syncRegistries({ rootDir })

    await expect(read(tasksOutput)).resolves.toContain(
      "import { createTasks as create_cleanup_tasks } from '#features/maintenance/cleanup/tasks'",
    )
    await expect(read(routersOutput)).resolves.not.toContain('cleanup')
  })

  it('接受非默认作用域顺序及含嵌套值、标点和注释的声明', async () => {
    await Promise.all([
      addFile(
        scopesPath,
        [
          '// const SCOPE_DEFINITIONS = { ignored: {} } as const',
          'export const SCOPE_DEFINITIONS = {',
          '  public: { nested: { values: [1, 2] }, label: "} as const, 忽略: {}" },',
          "  'partner': {},",
          '  /* ignored: {} */',
          '  admin: {},',
          '} as const',
        ].join('\n'),
      ),
      addSlice('audit-logs', ['partner', 'admin', 'public']),
    ])

    await syncRegistries({ rootDir })

    await expect(read(domainsOutput)).resolves.toMatch(
      /export const publicContract[\s\S]*export const partnerContract[\s\S]*export const adminContract[\s\S]*CONTRACT_ROUTERS = \{\n  public: publicContract,\n  partner: partnerContract,\n  admin: adminContract,\n\}/,
    )
    await expect(read(routersOutput)).resolves.toContain('partnerRouter as auditLogs_partnerRouter')
  })

  it('区分易混淆的域与作用域组合别名，避免生成重复导入绑定', async () => {
    await Promise.all([
      addFile(
        scopesPath,
        'export const SCOPE_DEFINITIONS = { fooAdmin: {}, admin: {} } as const\n',
      ),
      addSlice('a', ['fooAdmin']),
      addSlice('a-foo', ['admin']),
    ])

    await syncRegistries({ rootDir })

    const [domains, routers] = await Promise.all([read(domainsOutput), read(routersOutput)])
    expect(domains).toContain("import { contract as a_fooAdmin } from './domains/a/fooAdmin.ts'")
    expect(domains).toContain("import { contract as aFoo_admin } from './domains/a-foo/admin.ts'")
    expect(routers).toContain('fooAdminRouter as a_fooAdminRouter')
    expect(routers).toContain('adminRouter as aFoo_adminRouter')
  })

  it('忽略 CRLF 换行符差异，不产生误报漂移', async () => {
    await addSlice('audit-logs', ['admin'])
    await syncRegistries({ rootDir })

    const content = await read(domainsOutput)
    await addFile(domainsOutput, content.replaceAll('\n', '\r\n'))

    await expect(syncRegistries({ rootDir, check: true })).resolves.toEqual({
      ok: true,
      driftedFiles: [],
      files: outputPaths.filter((path) => path !== aiCapabilitiesOutput),
    })
  })

  it('预校验待新增切片的平铺混放与路由键冲突', async () => {
    await addSlice('users', ['admin'])

    await expect(validatePlannedSlice({ rootDir, name: 'probe', group: 'users' })).resolves.toEqual(
      expect.arrayContaining([
        expect.stringContaining('domains/users：已是平铺切片目录'),
        expect.stringContaining('features/users：已是平铺切片目录'),
      ]),
    )
    await expect(
      validatePlannedSlice({ rootDir, name: 'users', group: 'acceptance' }),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.stringContaining('domains：路由键「users」与现有切片 users 冲突'),
        expect.stringContaining('features：路由键「users」与现有切片 users 冲突'),
      ]),
    )
    await expect(
      validatePlannedSlice({ rootDir, name: 'order-note', group: 'sales' }),
    ).resolves.toEqual([])
  })

  it('Vite 插件在开发态布局临时不完整时不崩溃，并在 hotUpdate 中拦截过早热更', async () => {
    await addFile(domainsPath + '/broken/schema.ts')
    const errors: string[] = []
    const plugin = verlumaRegistryPlugin({ rootDir })
    const logger = {
      info: () => {},
      error: (message: string) => {
        errors.push(message)
      },
    }
    if (
      typeof plugin.configResolved !== 'function' ||
      typeof plugin.buildStart !== 'function' ||
      typeof plugin.hotUpdate !== 'function'
    ) {
      throw new Error('Vite 插件缺少预期生命周期钩子')
    }
    const callHook = <T>(fn: (...args: never[]) => T, ...args: unknown[]) =>
      Reflect.apply(fn, {}, args) as T

    await callHook(plugin.configResolved, { command: 'serve', logger })
    await expect(callHook(plugin.buildStart)).resolves.toBeUndefined()
    expect(errors.length).toBeGreaterThan(0)

    const result = await callHook(plugin.hotUpdate, {
      file: join(rootDir, domainsPath, 'broken', 'schema.ts'),
    })
    expect(result).toEqual([])
  })

  it('同步保持幂等，校验模式识别修改和缺失的输出，随后仅重写漂移文件', async () => {
    await addSlice('audit-logs', ['admin'])
    await syncRegistries({ rootDir })

    await expect(syncRegistries({ rootDir })).resolves.toMatchObject({
      ok: true,
      changedFiles: [],
    })
    await expect(syncRegistries({ rootDir, check: true })).resolves.toEqual({
      ok: true,
      driftedFiles: [],
      files: outputPaths.filter((path) => path !== aiCapabilitiesOutput),
    })

    await Promise.all([addFile(domainsOutput, '// 手动修改\n'), rm(join(rootDir, tasksOutput))])

    await expect(syncRegistries({ rootDir, check: true })).resolves.toEqual({
      ok: false,
      driftedFiles: [domainsOutput, tasksOutput],
      files: outputPaths.filter((path) => path !== aiCapabilitiesOutput),
    })
    await expect(read(domainsOutput)).resolves.toBe('// 手动修改\n')
    await expect(read(tasksOutput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(syncRegistries({ rootDir })).resolves.toMatchObject({
      changedFiles: [domainsOutput, tasksOutput],
    })
  })

  it('校验模式识别缺失和滞后的 AI 能力注册表', async () => {
    await addSlice('audit-logs', ['admin'])
    await addProvider('ai')
    await syncRegistries({ rootDir })
    const original = await read(aiCapabilitiesOutput)
    await rm(join(rootDir, aiCapabilitiesOutput))
    const drift = { ok: false, driftedFiles: [aiCapabilitiesOutput], files: outputPathsWithAi }

    await expect(syncRegistries({ rootDir, check: true })).resolves.toEqual(drift)
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })

    await Promise.all([
      addFile(aiCapabilitiesOutput, original),
      addFile(featuresPath + '/audit-logs/ai.ts'),
    ])

    await expect(syncRegistries({ rootDir, check: true })).resolves.toEqual(drift)
    await expect(read(aiCapabilitiesOutput)).resolves.toBe(original)
    await expect(syncRegistries({ rootDir })).resolves.toMatchObject({
      changedFiles: [aiCapabilitiesOutput],
    })
    await expect(read(aiCapabilitiesOutput)).resolves.toContain(
      '  return [create_auditLogs_aiCapabilities()] as const',
    )
  })

  it('单装外部入口只聚合显式发布的能力与指南，关闭技能或卸载后移除正文', async () => {
    const output = 'apps/api/src/composition/external.gen.ts'
    const file = featuresPath + '/external/skills/order-lookup/SKILL.md'
    await Promise.all([
      addProvider('external'),
      addFile(featuresPath + '/sales/orders/external.ts'),
      addFile(featuresPath + '/internal/ai.ts'),
      addFile(file, skillSource),
    ])
    await syncRegistries({ rootDir })
    const generated = await read(output)
    expect(generated).toContain('#features/sales/orders/external')
    expect(generated).not.toContain('internal')
    expect(generated).toContain("body: '按订单编号查询。'")
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })
    await addFile(file, skillSource.replace('enabled', 'disabled'))
    await syncRegistries({ rootDir })
    await expect(read(output)).resolves.not.toContain('order-lookup')
    await rm(join(rootDir, featuresPath, 'external'), { recursive: true })
    await syncRegistries({ rootDir })
    await expect(read(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('业务技能按切片生成，内容变化更新版本，停用和移除模块均不留下正文', async () => {
    const feature = featuresPath + '/sales/orders'
    const file = feature + '/skills/order-lookup/SKILL.md'
    await Promise.all([addProvider('ai'), addFile(feature + '/ai.ts'), addFile(file, skillSource)])
    await syncRegistries({ rootDir })
    const generated = await read(aiCapabilitiesOutput)
    expect(generated).toContain("name: 'order-lookup'")
    expect(generated).toContain("requiredTools: ['findOrder', 'queryUsers']")
    expect(generated).toContain("body: '按订单编号查询。'")
    const version = generated.match(/version: '([a-f0-9]{64})'/)?.[1]
    expect(version).toBeDefined()
    await addFile(file, skillSource.replaceAll('\n', '\r\n'))
    expect((await syncRegistries({ rootDir, check: true })).ok).toBe(true)
    await addFile(file, skillSource + '\n核对状态。')
    expect((await syncRegistries({ rootDir, check: true })).driftedFiles).toEqual([
      aiCapabilitiesOutput,
    ])
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).resolves.not.toContain(version!)
    await addFile(file, skillSource.replace('enabled', 'disabled'))
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).resolves.not.toContain('order-lookup')
    await addFile(file, skillSource)
    await addFile(
      feature + '/module.ts',
      "export const moduleManifest = { id: 'orders', deps: ['missing'] }",
    )
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).resolves.not.toContain('按订单编号查询')
  })

  it('拒绝技能重名、目录与声明不一致、错误状态、脚本和文件链接', async () => {
    const skill = '/skills/order-lookup/SKILL.md'
    const file = featuresPath + '/orders' + skill
    await Promise.all([
      addProvider('ai'),
      addFile(featuresPath + '/orders/ai.ts'),
      addFile(featuresPath + '/users/ai.ts'),
      addFile(featuresPath + '/users' + skill, skillSource),
      addFile(file, skillSource),
    ])
    const check = () => syncRegistries({ rootDir, check: true })
    await expect(check()).rejects.toThrow('业务技能重复注册')
    await addFile(file, skillSource.replace('order-lookup', 'other'))
    await expect(check()).rejects.toThrow('与目录同名')
    await addFile(file, skillSource.replace('enabled', 'unknown'))
    await expect(check()).rejects.toThrow('verluma-status')
    await rm(join(rootDir, file))
    await symlink(join(rootDir, featuresPath + '/users' + skill), join(rootDir, file))
    await expect(check()).rejects.toThrow('只允许一个常规文件')
    await rm(join(rootDir, file))
    await addFile(file, skillSource)
    await addFile(dirname(file) + '/scripts/run.ts')
    await expect(check()).rejects.toThrow('只允许一个常规文件')
  })

  it('从各切片 ai.ts 的 pages 派生前端 navigation.gen.ts', async () => {
    await Promise.all([
      addProvider('ai'),
      addSlice('ai', ['admin'], ['service.ts', 'router.ts']),
      addSlice('users', ['admin']),
      addFile(
        domainsPath + '/users/permissions.ts',
        "export const permissions = { 'user:read': {mutating:false}, 'user:write': {mutating:true} }",
      ),
      addFile(
        domainsPath + '/ai/permissions.ts',
        "export const permissions = { 'ai:use': {mutating:false} }",
      ),
      addFile(
        featuresPath + '/users/ai.ts',
        [
          'export function createAiCapabilities() {',
          '  return {',
          "    pages: [{ pathname: '/system/users', title: '用户管理', permission: 'user:read', selectionPermission: 'user:write', search: ['keyword', 'status'] }],",
          '  }',
          '}',
        ].join('\n'),
      ),
      addFile(
        featuresPath + '/dashboard/ai.ts',
        [
          'export function createAiCapabilities() {',
          '  return {',
          "    pages: [{ pathname: '/', title: '概览看板', permission: 'ai:use' }],",
          '  }',
          '}',
        ].join('\n'),
      ),
    ])

    await syncRegistries({ rootDir })
    const nav = await read(aiNavigationOutput)
    expect(nav).toContain("'/': 'ai:use'")
    expect(nav).toContain("'/system/users': 'user:read'")
    expect(nav).toContain('AI_PAGE_SELECTION_PERMISSIONS')
    expect(nav).toContain("'/system/users': 'user:write'")
    expect(nav).toContain('AI_KEYWORD_SEARCH_PATHNAMES')
    expect(nav).toContain('AI_STATUS_SEARCH_PATHNAMES')
  })

  it('忽略功能根目录的测试文件及以下划线开头的目录', async () => {
    await Promise.all([
      addSlice('audit-logs', ['admin']),
      addFile(featuresPath + '/integration.test.ts'),
      addFile(featuresPath + '/parity.property.test.ts'),
      addFile(featuresPath + '/_template/_invalid/deeper/index.ts'),
      addFile(featuresPath + '/audit-logs/logic.property.test.ts'),
      addFile(domainsPath + '/audit-logs/schema.test.ts'),
    ])

    await expect(syncRegistries({ rootDir })).resolves.toMatchObject({ ok: true })
    await expect(read(routersOutput)).resolves.not.toContain('_template')
  })
})

describe('助手能力注册门禁', () => {
  const agentPath = featuresPath + '/dicts/agent.ts'
  const pagePath = featuresPath + '/dicts/ai.ts'
  const query = (overrides = '') =>
    `import { defineAgentQuery } from '#shared/agent-query'
     export const agentQuery = defineAgentQuery({
       name: 'lookup', description: lookup.description, shape: lookup.shape,
       execute: lookup.execute, required: 'dict:read', output: { code: schema.code },
       nullable: true, ${overrides}
     })`
  const page = (form: string, extra = '') =>
    `const edit = { permission: 'dict:write', schema: input, description: '预填', prepare(input) {return input}, verify: check }
     export function createAiCapabilities() {
       return { pages: [{pathname: '/system/dicts', title: '字典', permission: 'dict:read', form: ${form}, ${extra}}] }
     }`

  beforeEach(async () => {
    await Promise.all([
      addSlice('dicts', ['admin']),
      addFile(
        domainsPath + '/dicts/permissions.ts',
        `export const permissions = {
          'dict:read': {mutating: false}, 'dict:write': {mutating: true},
          'item:read': {mutating: false}, 'item:write': {mutating: true}
        }`,
      ),
      addProvider('external'),
    ])
  })

  const crud = `import { defineCrudAi } from '#shared/ai/crud'
    import { adminContract } from '@verluma/contract'
    export const createAiCapabilities = defineCrudAi({
      pathname: '/system/dicts', title: '字典', permission: 'dict:read',
      search: ['keyword'], fields: ['code','name'],
      one: { name: 'find', contract: adminContract.dicts.get, input: ['id'], execute: find },
      list: { name: 'query', contract: adminContract.dicts.list, execute: list },
      form: { permission: 'dict:write', contract: adminContract.dicts.create,
        input: ['code','name'], identity: ['code'], read: findById },
    })`

  it('只装配已启用的 CRUD，前端仅接收表单白名单，外部入口不发布', async () => {
    await addProvider('ai')
    await addFile(pagePath + '.example', crud)
    await syncRegistries({ rootDir })
    await expect(read(aiNavigationOutput)).resolves.not.toContain('/system/dicts')
    await addFile(pagePath, crud)
    await syncRegistries({ rootDir })
    const nav = await read(aiNavigationOutput)
    expect(nav).toContain("'/system/dicts': { permission: 'dict:write', input: ['code', 'name'] }")
    expect(nav).not.toContain('findById')
    await expect(read(aiCapabilitiesOutput)).resolves.toContain(
      'crudAiFactories = [create_dicts_aiCapabilities]',
    )
    await expect(read('apps/api/src/composition/external.gen.ts')).resolves.not.toContain(
      'dicts/ai',
    )
  })

  it.each([
    ["fields: ['code','name']", 'fields: []', 'fields'],
    ["input: ['id']", "input: ['__proto__']", 'input'],
    ["'dict:write'", "'item:write'", '写权限'],
    ["'dict:read'", "'dict:write'", '读权限'],
    ["identity: ['code']", "identity: ['private']", 'identity'],
    ["['keyword']", "['private']", 'search'],
    ['dicts.get', 'users.get', '本切片'],
    ['read: findById', 'read: findById, stepUp: "always"', 'stepUp'],
    ['execute: list', 'execute: list, external: true', 'external'],
    ['#shared/ai/crud', './custom.ts', 'defineCrudAi'],
  ])('拒绝违规 CRUD 声明 %s → %s', async (from, to, reason) => {
    await addProvider('ai')
    await addFile(pagePath, crud.replace(from, to))
    await expect(syncRegistries({ rootDir })).rejects.toThrow(reason)
  })

  it('仅显式开放的固定读权限查询进入外部注册表，裁掉 AI 后仍检查声明', async () => {
    const external = 'apps/api/src/composition/external.gen.ts'
    await addFile('scripts/template/modules.mjs', '')
    await addFile(templateSourcePaths.guards, 'SELECT 1;\n{{GUARD_EXEMPT_CLAUSE}}\n;')
    await addFile(agentPath, query("external: true, resource: 'dict_type'"))
    await syncRegistries({ rootDir })
    await expect(read(external)).resolves.toContain('#features/dicts/agent')
    await expect(read(templateOutputPaths.modules)).resolves.toContain(agentPath)
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })
    await addProvider('ai')
    await addFile(agentPath, query())
    await addFile(pagePath, page('edit'))
    await syncRegistries({ rootDir })
    await expect(read(external)).resolves.not.toContain('#features/dicts/agent')
    await expect(read(templateOutputPaths.modules)).resolves.not.toContain(agentPath)
    await expect(read(aiCapabilitiesOutput)).resolves.toContain('#features/dicts/agent')
    await rm(join(rootDir, featuresPath, 'dicts'), { recursive: true })
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).resolves.not.toContain('#features/dicts/agent')
    await expect(read(aiNavigationOutput)).resolves.not.toContain('/system/dicts')
  })

  it('非字典读权限可以独立发布，拒绝同名外部工具和保留名称', async () => {
    const published = query("external: true, resource: 'item'").replace(
      "'dict:read'",
      "'item:read'",
    )
    await addFile(agentPath, published)
    await syncRegistries({ rootDir })
    await expect(read('apps/api/src/composition/external.gen.ts')).resolves.toContain(
      '#features/dicts/agent',
    )
    await addFile(featuresPath + '/items/agent.ts', published)
    await expect(syncRegistries({ rootDir })).rejects.toThrow('外部工具重名')
    await addFile(agentPath, published.replace("'lookup'", "'readBusinessSkill'"))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('外部工具重名')
  })

  it('同一切片独立发布多个查询，接入两端的技能仅依赖显式发布的声明', async () => {
    const external = 'apps/api/src/composition/external.gen.ts'
    const file = featuresPath + '/dicts/skills/order-lookup/SKILL.md'
    const shared = skillSource.replace(
      'findOrder queryUsers',
      'lookup listItems\n  verluma-external: true',
    )
    const source =
      query("external: true, resource: 'dict_type'").replace(
        'import { defineAgentQuery',
        'import { defineAgentList, defineAgentQuery',
      ) +
      `
      export const memberList = defineAgentList({
        name: 'listItems', description: '查询', shape: {}, execute: list,
        output: { id }, embeddedOnly: { label }, required: ['item:read', 'dict:read'],
        external: true, resource: 'item', externalScope: 'item:list', currentTurnOnly: true
      })
      export const embedded = defineAgentQuery({
        name: 'private', description: '内部', shape: {}, execute: one,
        output: { id }, required: 'dict:read'
      })`
    await Promise.all([
      addProvider('ai'),
      addFile('scripts/template/modules.mjs', ''),
      addFile(templateSourcePaths.guards, 'SELECT 1;\n{{GUARD_EXEMPT_CLAUSE}}\n;'),
      addFile(agentPath, source),
      addFile(file, shared),
    ])
    await syncRegistries({ rootDir })
    const [published, embedded] = await Promise.all([read(external), read(aiCapabilitiesOutput)])
    for (const content of [published, embedded]) {
      expect(content).toContain('memberList as')
      expect(content).toContain('agentQuery as')
      expect(content).toContain('按订单编号查询。')
    }
    expect(embedded).toContain('...defineAiRelation(')
    expect(embedded).toContain('.required[0]')
    expect(embedded).toContain('.required[1]')
    expect(published).not.toContain('defineAiRelation')
    expect(embedded).toContain('embedded as')
    expect(published).not.toContain('embedded as')
    const delivery = await read(templateOutputPaths.modules)
    expect(delivery.split(agentPath)).toHaveLength(2)
    expect(delivery).toContain(file)
    const index = (await readDomainIndex(rootDir)).find((item) => item.id === 'dicts')
    expect(index?.agentQueries).toContainEqual(
      expect.objectContaining({
        name: 'listItems',
        required: ['item:read', 'dict:read'],
        external: true,
        externalScope: 'item:list',
        fields: ['id'],
        resource: 'item',
        embeddedOnly: ['label'],
        currentTurnOnly: true,
        paged: true,
      }),
    )
    expect(index?.businessSkills).toContainEqual(
      expect.objectContaining({
        name: 'order-lookup',
        external: true,
        requiredTools: ['lookup', 'listItems'],
      }),
    )
    await addFile(
      agentPath,
      source.replace("external: true, resource: 'item', externalScope: 'item:list',", ''),
    )
    await syncRegistries({ rootDir })
    expect(await read(external)).not.toContain('按订单编号查询。')
    expect(await read(templateOutputPaths.modules)).not.toContain(file)
    expect(await read(aiCapabilitiesOutput)).toContain('按订单编号查询。')
    await addFile(agentPath, source)
    await addFile(file, skillSource)
    await syncRegistries({ rootDir })
    expect(await read(external)).not.toContain('按订单编号查询。')
    expect(await read(aiCapabilitiesOutput)).toContain('按订单编号查询。')
    await addFile(file, shared.replace('external: true', 'external: yes'))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('verluma-external')
    await addFile(file, shared)
    await addFile(agentPath, source.replace("'listItems'", "'lookup'"))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('重名')
    await addFile(agentPath, source.replace('item:read', 'item:write'))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('读权限')
    await addFile(agentPath, source.replace('item:list', 'item:write'))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('externalScope')
    await addFile(agentPath, source.replace('embeddedOnly: { label }', 'embeddedOnly: { id }'))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('embeddedOnly')
    await addFile(agentPath, source)
    await rm(join(rootDir, featuresPath, 'ai'), { recursive: true })
    await syncRegistries({ rootDir })
    expect(await read(external)).toContain('按订单编号查询。')
    await rm(join(rootDir, featuresPath, 'dicts'), { recursive: true })
    await syncRegistries({ rootDir })
    expect(await read(external)).not.toContain('按订单编号查询。')
    expect(await read(external)).not.toContain('memberList')
  })

  it('撤掉字典适配后仅保留独立外部查询，交接路由和前端入口一并撤下', async () => {
    const external = 'apps/api/src/composition/external.gen.ts'
    const frontend = 'apps/admin/src/app/modules/external.gen.ts'
    await addBinding('apps/admin/src/app/modules/external')
    await addBinding('apps/admin/src/app/modules/external-notices')
    await addFile(
      agentPath,
      query("external: true, resource: 'dict_type', externalAdapter: 'external-dicts'"),
    )
    await addFile(
      featuresPath + '/items/agent.ts',
      query("external: true, resource: 'item'")
        .replace("'dict:read'", "'item:read'")
        .replace("'lookup'", "'lookupItem'"),
    )
    const noticeFrontend = 'apps/admin/src/app/modules/external-notices.gen.ts'
    await addSlice('external-notices', ['admin'])
    await addFile(
      featuresPath + '/external-notices/module.ts',
      "export const moduleManifest = { id: 'external-notices', registry: { bindings: ['admin:external-notices'] }, deps: ['external'] }",
    )
    await addFile(featuresPath + '/external-notices/external.ts')
    await addSlice('external-dicts', ['admin'])
    await addFile(
      featuresPath + '/external-dicts/module.ts',
      "export const moduleManifest = { id: 'external-dicts', registry: { bindings: ['admin:external'] }, deps: ['external', 'dicts'] }",
    )
    await addFile(featuresPath + '/external-dicts/external.ts')
    await syncRegistries({ rootDir })
    await expect(read(external)).resolves.toContain('#features/dicts/agent')
    await expect(read(external)).resolves.toContain('#features/external-dicts/external')
    await expect(read(frontend)).resolves.toContain('./external.installed.ts')
    await expect(read(routersOutput)).resolves.toContain('#features/external-dicts/router')
    await rm(join(rootDir, featuresPath, 'external-dicts'), { recursive: true })
    await rm(join(rootDir, domainsPath, 'external-dicts'), { recursive: true })
    await syncRegistries({ rootDir })
    await expect(read(external)).resolves.toContain('#features/items/agent')
    await expect(read(external)).resolves.not.toContain('dicts')
    await expect(read(frontend)).resolves.toContain('./external.absent.ts')
    await expect(read(noticeFrontend)).resolves.toContain('./external-notices.installed.ts')
    await expect(read(external)).resolves.toContain('#features/external-notices/external')
    await expect(read(routersOutput)).resolves.toContain('#features/external-notices/router')
    await expect(read(routersOutput)).resolves.not.toContain('#features/external-dicts/router')
  })

  it.each([
    [query().replace('output: { code: schema.code },', ''), 'output'],
    [query().replace('{ code: schema.code }', '{}'), 'output'],
    [query().replace('{ code: schema.code }', 'allFields'), 'output'],
    [query().replace('code: schema.code', '...allFields'), '属性'],
    [query().replace('code: schema.code', '__proto__: schema.code'), 'output'],
    [query().replace('code: schema.code', 'items: rows'), 'items'],
    [query().replace("'dict:read'", "'dict:write'"), '读权限'],
    [query().replace("'dict:read'", "'unknown:read'"), '读权限'],
    [query().replace("'dict:read'", 'lookup.required'), '读权限'],
    [query().replace("'dict:read'", "['dict:read', 'dict:read']"), '两端不同'],
    [query().replace("'dict:read'", "['dict:read', lookup.required]"), '读权限'],
    [query('external: true'), 'resource'],
    [query('external: true, resource: source'), 'resource'],
    [query("external: true, resource: 'item', externalAdapter: dynamic"), 'externalAdapter'],
    [query("resource: 'dict_type'"), 'resource'],
    [query("external: true, resource: 'item'").replace("'lookup'", 'lookup.name'), 'name'],
    [query('external: flag'), 'external'],
    [query().replace('nullable: true', 'nullable: maybe'), 'nullable'],
    [query('stepUp: "required"'), 'stepUp'],
    [query('writeTools: []'), 'writeTools'],
    [query('external: true, external: false'), '属性'],
    [query().replace('= defineAgentQuery(', '= defineWriteTool('), 'defineAgentQuery'],
    [query().replace('#shared/agent-query', './unverified.ts'), 'defineAgentQuery'],
    [query().replace('import {', 'import type {'), 'defineAgentQuery'],
  ])('拒绝非法共享查询 %s', async (source, reason) => {
    await addFile(agentPath, source)
    await expect(syncRegistries({ rootDir })).rejects.toThrow(reason)
  })

  it.each([
    [page('edit').replace("'dict:read'", "'dict:write'"), '读权限'],
    [page('edit', "selectionPermission: 'missing:read'"), 'selectionPermission'],
    [page('edit', "stepUp: 'always'"), 'stepUp'],
    [page('edit').replace("'dict:write'", "'item:write'"), '写权限'],
    [page('edit').replace("'dict:write'", "'dict:read'"), '写权限'],
    [page('edit').replace('schema: input,', ''), 'schema'],
    [page('edit').replace('verify: check', 'stepUp: "always", verify: check'), 'stepUp'],
    [page('edit').replace('verify: check', 'execute: write, verify: check'), 'execute'],
    [page('other'), 'form'],
  ])('拒绝越界页面和表单声明 %s', async (source, reason) => {
    await addProvider('ai')
    await addFile(pagePath, source)
    await expect(syncRegistries({ rootDir })).rejects.toThrow(reason)
  })
})

describe('注册表源文件校验', () => {
  it('一次汇总两个来源的禁用胶水文件、未知文件和根目录散落文件', async () => {
    await Promise.all([
      addSlice('audit-logs', ['admin']),
      addFile(domainsPath + '/audit-logs/index.ts'),
      addFile(domainsPath + '/audit-logs/partner.ts'),
      addFile(domainsPath + '/root.test.ts'),
      addFile(featuresPath + '/audit-logs/index.ts'),
      addFile(featuresPath + '/audit-logs/helper.ts'),
      addFile(featuresPath + '/_not-a-directory.ts'),
    ])

    const run = syncRegistries({ rootDir })
    await expect(run).rejects.toBeInstanceOf(RegistryValidationError)
    await expect(run).rejects.toMatchObject({
      violations: [
        expect.stringContaining('_not-a-directory.ts：根目录不允许'),
        expect.stringMatching(/helper\.ts.*logic\.ts.*tasks\.ts.*ai\.ts.*README\.md/),
        expect.stringMatching(
          /index\.ts.*胶水文件.*routers\.gen\.ts \/ tasks\.gen\.ts \/ ai-capabilities\.gen\.ts/,
        ),
        expect.stringMatching(/index\.ts.*胶水文件.*domains\.gen\.ts/),
        expect.stringMatching(/partner\.ts.*schema\.ts.*admin\.ts.*client\.ts.*public\.ts/),
        expect.stringContaining('root.test.ts：根目录不允许'),
      ],
    })
    await expect(read(domainsOutput)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('打印模块共享 JSON 输入并通过 HTTP 提供 PDF，不生成空的 RPC 路由', async () => {
    await addBinding('apps/admin/src/app/modules/printing')
    await addSlice('printing', [], [])
    await addFile(
      featuresPath + '/printing/module.ts',
      "export const moduleManifest = {id: 'printing', registry: {schemaOnly:true, assetDirectories:['templates','examples'], bindings:['admin:printing']}, contributes:{httpPlugins:[plugin]}}",
    )
    await addFile(featuresPath + '/printing/templates/dict-items.typ')
    await addFile(featuresPath + '/printing/examples/main.ts')
    await syncRegistries({ rootDir })
    expect(await read(domainsOutput)).toContain('./domains/printing/schema.ts')
    expect(await read(routersOutput)).not.toContain('printing')
    expect(await read('apps/admin/src/app/modules/printing.gen.ts')).toContain('printing.installed')
  })

  it('分别报告缺少 schema.ts 和作用域文件', async () => {
    await Promise.all([
      addFile(domainsPath + '/no-schema/admin.ts'),
      addFile(domainsPath + '/no-scope/schema.ts'),
      addFile(featuresPath + '/no-schema/router.ts'),
      addFile(featuresPath + '/no-scope/router.ts'),
    ])

    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: [
        expect.stringContaining('no-schema：缺少必需的 schema.ts'),
        expect.stringContaining('no-scope：至少需要一个作用域文件'),
      ],
    })
  })

  it('拒绝两个扫描树中的非法目录段、空目录、混放和超深目录', async () => {
    await Promise.all([
      addSlice('Mixed/_child', ['admin']),
      addFile(domainsPath + '/Mixed/schema.ts'),
      addFile(featuresPath + '/Mixed/router.ts'),
      addFile(domainsPath + '/nested/depth/too-deep/schema.ts'),
      addFile(featuresPath + '/nested/depth/too-deep/router.ts'),
      mkdir(join(rootDir, domainsPath, 'empty')),
      mkdir(join(rootDir, featuresPath, 'empty')),
    ])

    await expect(syncRegistries({ rootDir, check: true })).rejects.toMatchObject({
      violations: expect.arrayContaining(
        [domainsPath, featuresPath].flatMap((path) => [
          expect.stringContaining(path + '/Mixed：目录名必须匹配'),
          expect.stringContaining(path + '/Mixed/_child：目录名必须匹配'),
          expect.stringContaining(path + '/Mixed：不允许文件与子目录混放'),
          expect.stringContaining(path + '/empty：不允许空目录'),
          expect.stringContaining(path + '/nested/depth/too-deep：目录深度不得超过两层'),
        ]),
      ),
    })
  })

  it('按叶目录的 camelCase 键检查契约和功能目录的冲突', async () => {
    await Promise.all([
      addSlice('group-a/probe-item', ['admin'], ['router.ts', 'ai.ts']),
      addSlice('group-b/probe--item', ['public'], ['router.ts', 'ai.ts']),
    ])

    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: [featuresPath, domainsPath].map((path) =>
        expect.stringContaining(
          path + '：路由键「probeItem」冲突（group-a/probe-item、group-b/probe--item）',
        ),
      ),
    })
  })

  it('按完整相对路径双向匹配契约和路由文件', async () => {
    await Promise.all([
      addSlice('group-a/probe', ['admin'], ['logic.ts']),
      addFile(featuresPath + '/group-b/probe/router.ts'),
    ])

    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: expect.arrayContaining([
        expect.stringContaining('group-a/probe/router.ts：缺少契约对应的路由文件'),
        expect.stringContaining('group-b/probe/router.ts：缺少对应的契约目录'),
      ]),
    })
  })

  it.each([
    ['空作用域', 'export const SCOPE_DEFINITIONS = {} as const', '至少需要声明一个作用域'],
    [
      '非法名称',
      "export const SCOPE_DEFINITIONS = { 'bad-scope': {} } as const",
      '必须是有效的标识符',
    ],
    [
      '重复名称',
      'export const SCOPE_DEFINITIONS = { admin: {}, admin: {} } as const',
      '重复声明作用域',
    ],
    ['缺少 as const', 'export const SCOPE_DEFINITIONS = { admin: {} }', '应声明 SCOPE_DEFINITIONS'],
    [
      '顶层属性缺少逗号',
      'export const SCOPE_DEFINITIONS = { admin: {} client: {} } as const',
      'TypeScript 语法错误',
    ],
    [
      '首字母大写导出类型名冲突',
      'export const SCOPE_DEFINITIONS = { admin: {}, Admin: {} } as const',
      '导出类型名「AdminContract」冲突',
    ],
  ])('拒绝%s', async (_, source, message) => {
    await addFile(scopesPath, source)

    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: expect.arrayContaining([expect.stringContaining(message)]),
    })
  })
})

describe('模块声明驱动的静态入口', () => {
  const admin = 'apps/admin/src/app/modules/preview'
  const contract = 'libs/contract/src/extensions/document-audit'
  const module = featuresPath + '/documents/module.ts'

  it('新增独立 HTTP 模块、撤掉依赖和彻底移除入口，索引与模板跟随装配变化', async () => {
    await Promise.all([
      addBinding(admin),
      addBinding(contract),
      addSlice('documents', [], []),
      addFile(featuresPath + '/storage/service.ts'),
      addFile(featuresPath + '/documents/assets/form.txt'),
      addFile('scripts/template/modules.mjs', ''),
      addFile(templateSourcePaths.guards, '{{GUARD_EXEMPT_CLAUSE}}'),
      addFile(
        module,
        `throw new Error('不可执行')
        export const moduleManifest = {id:'documents', deps:['storage'],
          files:['${featuresPath}/documents/**','${domainsPath}/documents/**'],
          registry: {bindings:['admin:preview','contract:document-audit'], schemaOnly:true, assetDirectories:['assets']},
          contributes:{httpPlugins:[plugin]}}`,
      ),
    ])
    await syncRegistries({ rootDir })
    const index = await readApplicationIndex(rootDir)
    expect(index.driftedFiles).toEqual([])
    expect(index.modules).toMatchObject([
      {
        id: 'documents',
        dependencies: ['storage'],
        capabilities: ['httpPlugins'],
        registry: { bindings: [admin, contract] },
      },
    ])
    expect(await read(domainsOutput)).toContain('documents/schema.ts')
    expect(await read(routersOutput)).not.toContain('documents')
    const template = await read(templateOutputPaths.modules)
    for (const base of [admin, contract]) {
      expect(template).toContain(base + '.installed.ts')
      expect(template).not.toContain(base + '.absent.ts')
    }
    expect(await read(admin + '.gen.ts')).toContain('./preview.installed.ts')
    expect(await read(contract + '.gen.ts')).toContain('./document-audit.installed.ts')

    await rm(join(rootDir, featuresPath, 'storage'), { recursive: true })
    await syncRegistries({ rootDir })
    expect((await readApplicationIndex(rootDir)).modules).toEqual([])
    expect(await readDomainIndex(rootDir)).toEqual([])
    expect(await read(domainsOutput)).not.toContain('documents')
    expect(await read(outputPaths[7]!)).not.toContain('#features/documents')
    expect(await read(admin + '.gen.ts')).toContain('./preview.absent.ts')

    await Promise.all([
      rm(join(rootDir, featuresPath, 'documents'), { recursive: true }),
      rm(join(rootDir, domainsPath, 'documents'), { recursive: true }),
      rm(join(rootDir, admin + '.installed.ts')),
      rm(join(rootDir, contract + '.installed.ts')),
      rm(join(rootDir, contract + '.absent.ts')),
      addFile('apps/admin/src/app/modules/local.gen.ts', '// 私有文件'),
    ])
    expect((await syncRegistries({ rootDir, check: true })).driftedFiles).toContain(
      contract + '.gen.ts',
    )
    expect(await read(contract + '.gen.ts')).toContain('absent')
    await syncRegistries({ rootDir })
    expect(await read(templateOutputPaths.modules)).not.toContain('documents')
    expect(await read(outputPaths[7]!)).not.toContain('documents')
    expect(await read(admin + '.gen.ts')).toContain('./preview.absent.ts')
    await expect(read(contract + '.gen.ts')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await read('apps/admin/src/app/modules/local.gen.ts')).toBe('// 私有文件')
    expect((await syncRegistries({ rootDir })).changedFiles).toEqual([])
  })

  it.each([
    ["bindings:['admin:../escape']", '非法绑定'],
    ["bindings:['other:preview']", '非法绑定'],
    ['bindings: computed', '字符串字面量数组'],
    ["bindings:['admin:preview','admin:preview']", '重复'],
    ["bindings:['contract:missing']", '缺少绑定实现'],
    ["assetDirectories:['skills']", 'assetDirectories'],
    ["assetDirectories:['missing']", '缺少声明的资源目录'],
    ['schemaOnly: true', 'httpPlugins'],
    ['schemaOnly: false', 'schemaOnly'],
    ["provider:'missing'", 'provider'],
    ['unknown:true', 'registry.unknown'],
  ])('拒绝非法声明 %s，校验失败不写盘', async (registry, message) => {
    await addBinding(admin)
    await addFile(module, `export const moduleManifest={id:'documents',registry:{${registry}}}`)
    await expect(syncRegistries({ rootDir })).rejects.toThrow(message)
    await expect(read(admin + '.gen.ts')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('可选模块不能带走核心的缺省实现', async () => {
    await addBinding(admin)
    await addFile(
      module,
      `export const moduleManifest = { id:'documents',
        files:['${module}','${admin}.absent.ts'], registry:{bindings:['admin:preview']} }`,
    )
    await expect(syncRegistries({ rootDir })).rejects.toThrow('必须随核心交付')
  })

  it('跨模块绑定冲突、重复的聚合入口与缺失的缺省实现均报错', async () => {
    const declare = (id: string) =>
      addFile(
        featuresPath + '/' + id + '/module.ts',
        `export const moduleManifest = { id:'${id}', registry:{provider:'ai', bindings:['admin:preview']} }`,
      )
    await Promise.all([addBinding(admin), declare('documents'), declare('viewer')])
    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: expect.arrayContaining([
        expect.stringContaining('只能有一个模块'),
        expect.stringContaining('重复'),
      ]),
    })
    await rm(join(rootDir, featuresPath, 'viewer'), { recursive: true })
    await rm(join(rootDir, admin + '.absent.ts'))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('.absent.ts')
  })

  it('Vite 监听新增的缺省入口，提交检查也追踪动态生成物', async () => {
    await syncRegistries({ rootDir })
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: rootDir })
    await git('init', '--quiet')
    await git('add', '--all')
    const plugin = verlumaRegistryPlugin({ rootDir })
    const file = admin + '.absent.ts'
    await addFile(file)
    if (typeof plugin.hotUpdate !== 'function') {
      throw new Error('缺少热更新钩子')
    }
    await Reflect.apply(plugin.hotUpdate, {}, [{ file: join(rootDir, file) }])
    expect(await read(admin + '.gen.ts')).toContain('./preview.absent.ts')
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(await runCli(['--root', rootDir, '--staged'])).toBe(1)
      expect(stderr.mock.calls.flat().join('')).toContain(admin + '.gen.ts')
      expect(stderr.mock.calls.flat().join('')).toContain(file)
    } finally {
      stderr.mockRestore()
    }
  })
})

describe('模块交付文件集合与守卫脚本', () => {
  const templateDir = 'scripts/template'

  async function addDeliverableModule(id: string, files: string) {
    await addFile(`${featuresPath}/${id}/service.ts`)
    await addFile(
      `${featuresPath}/${id}/module.ts`,
      `export const moduleManifest = { id: '${id}', files: ${files}, guardExempt: ['${id}_logs'] }`,
    )
  }

  it('按清单生成模板产物并在守卫脚本里展开 guardExempt', async () => {
    await addDeliverableModule('widgets', `['${featuresPath}/widgets/**']`)
    await addFile(templateSourcePaths.guards, 'SELECT 1;\n{{GUARD_EXEMPT_CLAUSE}}\n;')
    await addFile(`${templateDir}/modules.mjs`, '')

    const result = await syncRegistries({ rootDir })
    expect(result.files).toEqual(
      expect.arrayContaining([templateOutputPaths.modules, templateOutputPaths.guards]),
    )
    const [deliverables, guards] = await Promise.all([
      read(templateOutputPaths.modules),
      read(templateOutputPaths.guards),
    ])
    expect(deliverables).toContain('widgets: {')
    expect(deliverables).toContain(`'${featuresPath}/widgets/**'`)
    expect(guards).toContain("AND table_name NOT IN ('widgets_logs')")
  })

  it('派生工程从当前模块清单生成数据库守卫，不生成模板模块清单', async () => {
    await addDeliverableModule('widgets', `['${featuresPath}/widgets/**']`)
    await addFile(templateSourcePaths.guards, '{{GUARD_EXEMPT_CLAUSE}}')
    const result = await syncRegistries({ rootDir })
    expect(result.files).not.toContain(templateOutputPaths.modules)
    expect(await read(templateOutputPaths.guards)).toContain(
      "AND table_name NOT IN ('widgets_logs')",
    )
  })

  it('连字符模块 id 生成可被直接导入的产物', async () => {
    await addDeliverableModule('audit-hooks', `['${featuresPath}/audit-hooks/**']`)
    await addFile(templateSourcePaths.guards, 'SELECT 1;\n{{GUARD_EXEMPT_CLAUSE}}\n;')
    await addFile(`${templateDir}/modules.mjs`, '')

    await syncRegistries({ rootDir })
    // 断言真实求值而非字符串匹配：kebab-case 键不引号化会写出无法解析的 `audit-hooks: {`。
    const generated = await import(pathToFileURL(join(rootDir, templateOutputPaths.modules)).href)
    expect(Object.keys(generated.moduleDeliverables)).toContain('audit-hooks')
    expect(generated.moduleDeliverables['audit-hooks'].files).toEqual([
      `${featuresPath}/audit-hooks/**`,
    ])
  })

  it('守卫脚本模板未暂存时提交检查失败', async () => {
    const execFileAsync = promisify(execFile)
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: rootDir })
    await addDeliverableModule('widgets', `['${featuresPath}/widgets/**']`)
    await addFile(templateSourcePaths.guards, 'SELECT 1;\n{{GUARD_EXEMPT_CLAUSE}}\n;')
    await addFile(`${templateDir}/modules.mjs`, '')
    await syncRegistries({ rootDir })
    await git('init', '--quiet')
    await git('add', '--all')

    // 工作树里的模板与产物保持一致，只让暂存区的模板停在旧版本。
    await addFile(templateSourcePaths.guards, 'SELECT 2;\n{{GUARD_EXEMPT_CLAUSE}}\n;')
    await syncRegistries({ rootDir })
    await git('add', templateOutputPaths.guards)

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      await expect(runCli(['--root', rootDir, '--staged'])).resolves.toBe(1)
      expect(stderr.mock.calls.flat().join('')).toContain(templateSourcePaths.guards)
    } finally {
      stderr.mockRestore()
    }
  })

  it('命名空间内有未声明文件或 glob 落空时拒绝生成', async () => {
    await addFile(`${featuresPath}/widgets/service.ts`)
    await addFile(
      `${featuresPath}/widgets/module.ts`,
      "export const moduleManifest = { id: 'widgets', files: [] }",
    )
    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: expect.arrayContaining([
        expect.stringContaining(
          `${featuresPath}/widgets/service.ts 落在模块命名空间内但未在 files 中声明`,
        ),
      ]),
    })

    await addFile(
      `${featuresPath}/widgets/module.ts`,
      `export const moduleManifest = { id: 'widgets', files: ['${featuresPath}/ghost/**'] }`,
    )
    await expect(syncRegistries({ rootDir })).rejects.toMatchObject({
      violations: expect.arrayContaining([expect.stringContaining('文件 glob 未匹配任何文件')]),
    })
  })

  it(
    '文件改名后 CI 与 Oxlint 指向同一条失效的声明，更新后同时恢复',
    { timeout: 30_000 },
    async () => {
      const manifest = `${featuresPath}/widgets/module.ts`
      const before = `${featuresPath}/widgets/logic.ts`
      const after = `${featuresPath}/widgets/service.ts`
      const declare = (path: string) =>
        addFile(
          manifest,
          `export const moduleManifest = { id: 'widgets', files: [\n  '${manifest}',\n  '${path}',\n] }`,
        )
      const lint = () =>
        promisify(execFile)(
          process.execPath,
          [
            fileURLToPath(import.meta.resolve('vite-plus/bin')),
            'lint',
            '-c',
            '.oxlintrc.json',
            '-f',
            'json',
            join(rootDir, manifest),
          ],
          { cwd: join(import.meta.dirname, '../../..'), encoding: 'utf8' },
        )
      await addFile(before)
      await declare(before)
      await syncRegistries({ rootDir })
      const check = () => syncRegistries({ rootDir, check: true })
      expect((await check()).ok).toBe(true)
      await lint()

      await rename(join(rootDir, before), join(rootDir, after))
      const message = `文件 glob 未匹配任何文件：${before}`
      await expect(check()).rejects.toMatchObject({
        violations: expect.arrayContaining([`${manifest}：${message}`]),
      })
      const failed = await lint().then(
        () => undefined,
        (error: ExecFileException & { stdout: string }) => error,
      )
      expect(failed?.code).toBe(1)
      expect(JSON.parse(failed!.stdout).diagnostics).toMatchObject([
        { message, labels: [{ span: { line: 3, column: 3, length: before.length + 2 } }] },
      ])

      await declare(after)
      expect((await check()).ok).toBe(true)
      await lint()
    },
  )
})

describe('模块裁剪与数据库聚合', () => {
  it('仅允许一个生效模块提供范围策略，缺依赖的贡献不占用槽位', async () => {
    const pluginDir = 'apps/api/src/http/plugins'
    const manifest = (id: string, deps: string[]) =>
      `const scopeStrategy = {}; export const moduleManifest = {id:'${id}',deps:${JSON.stringify(deps)},contributes:{scopeStrategy}}`
    await addFile(pluginDir + '/first.module.ts', manifest('first', []))
    await addFile(pluginDir + '/second.module.ts', manifest('second', ['missing']))
    await syncRegistries({ rootDir })
    await expect(read(outputPaths[8]!)).resolves.toContain('first.module.ts')
    await expect(read(outputPaths[9]!)).resolves.toContain(
      'export const hasDepartmentScope: boolean = true',
    )
    await addFile(pluginDir + '/second.module.ts', manifest('second', []))
    await expect(syncRegistries({ rootDir })).rejects.toThrow('只能有一个模块注册 scopeStrategy')
  })

  it('新旧数据库入口导出相同的表、枚举和注释', async () => {
    const [schema, generated, comments, generatedComments] = await Promise.all([
      import('../../db/src/schema/index.ts'),
      import('../../db/src/schema/schema.gen.ts'),
      import('../../db/src/comments.ts'),
      import('../../db/src/comments.gen.ts'),
    ])
    expect(Object.entries(generated)).toEqual(Object.entries(schema))
    expect(generatedComments.commentDescriptors).toHaveLength(comments.commentDescriptors.length)
    expect(new Set(generatedComments.commentDescriptors)).toEqual(
      new Set(comments.commentDescriptors),
    )
  })

  it('移除可选域后清理权限、AI 工具及缺少依赖的整个模块导入', async () => {
    const pluginDir = 'apps/api/src/http/plugins'
    const manifest = (id: string, deps: string[]) =>
      `export const moduleManifest = { id: '${id}', deps: ${JSON.stringify(deps)} }`
    await Promise.all([
      addSlice('dicts', ['public'], ['router.ts', 'ai.ts']),
      addFile(
        domainsPath + '/dicts/permissions.ts',
        "export const permissions = {'dict:read': {}}",
      ),
      addProvider('ai'),
      addSlice('ai', ['admin']),
      addFile(pluginDir + '/a2a.module.ts', manifest('a2a', ['dicts'])),
      addFile(pluginDir + '/consumer.module.ts', manifest('consumer', ['a2a'])),
    ])
    await syncRegistries({ rootDir })
    await expect(read(outputPaths[6]!)).resolves.toContain("from './domains/dicts/permissions.ts'")
    await expect(read(outputPaths[7]!)).resolves.toContain(
      "from '../http/plugins/consumer.module.ts'",
    )
    await expect(read(aiCapabilitiesOutput)).resolves.toContain("from '#features/dicts/ai'")

    await rm(join(rootDir, featuresPath, 'ai'), { recursive: true })
    await syncRegistries({ rootDir })
    await expect(read(aiCapabilitiesOutput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(read(domainsOutput)).resolves.not.toContain('ai_admin')
    await expect(read(routersOutput)).resolves.not.toContain('#features/ai/router')
    await rm(join(rootDir, domainsPath, 'dicts'), { recursive: true })
    await syncRegistries({ rootDir })
    await expect(read(outputPaths[6]!)).resolves.not.toContain('dict')
    await expect(read(outputPaths[7]!)).resolves.not.toContain("from '../http/plugins/")
    await expect(syncRegistries({ rootDir, check: true })).resolves.toMatchObject({ ok: true })
  })

  it.each([
    ['libs/db/src/schema/bad.comments.ts', 'export const missing = []', '须导出 *Comments'],
    ['libs/db/src/schema/bad.comments.ts', 'export const badComments = [', 'TypeScript 语法错误'],
    [scopesPath, 'export const OTHER = {} as const', '应声明 SCOPE_DEFINITIONS'],
    [scopesPath, scopeSource + '\nconst broken = (', 'TypeScript 语法错误'],
  ])('声明破损时不改写产物 %s', async (path, source, message) => {
    await addFile(path, source)
    await expect(syncRegistries({ rootDir })).rejects.toThrow(message)
    await expect(read(domainsOutput)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
