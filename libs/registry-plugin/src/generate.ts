import { createHash, randomUUID } from 'node:crypto'
import { type Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, matchesGlob, resolve } from 'node:path'

import {
  genArrayFromRaw,
  genExport,
  genImport,
  genObjectFromRawEntries,
  type ESMImport,
} from 'knitwork'
import * as ts from 'typescript/ast'
import { format } from 'vite-plus/fmt'

import formatConfig from '../../../.oxfmtrc.json' with { type: 'json' }
import { unwrapExpression } from './ast.ts'
import { deliveryGlobError, deliveryRoots, isDeliveryDirectory } from './module-deliverables.ts'
import { resolveActiveModules } from './resolve-modules.ts'
import { exportedConstants, withSourceReader, type ReadSources } from './source.ts'

export const registrySourcePaths = {
  schema: 'libs/db/src/schema',
  plugins: 'apps/api/src/http/plugins',
  scopes: 'libs/contract/src/scopes.ts',
  domains: 'libs/contract/src/domains',
  features: 'apps/api/src/features',
} as const

const aiNavigationOutput = 'apps/admin/src/features/ai/navigation.gen.ts'
const externalOutput = 'apps/api/src/composition/external.gen.ts'
export const bindingRoots = {
  admin: 'apps/admin/src/app/modules',
  contract: 'libs/contract/src/extensions',
} as const

/** 静态产物之外，这两个目录下的绑定入口随模块和缺省实现变化。 */
export function isBindingOutput(path: string) {
  return Object.values(bindingRoots).some(
    (root) =>
      path.startsWith(root + '/') && /^[a-z][a-z0-9-]*\.gen\.ts$/.test(path.slice(root.length + 1)),
  )
}

export const registryOutputPaths = [
  'libs/contract/src/domains.gen.ts',
  'apps/api/src/composition/routers.gen.ts',
  'apps/api/src/composition/tasks.gen.ts',
  'apps/api/src/composition/ai-capabilities.gen.ts',
  'libs/db/src/schema/schema.gen.ts',
  'libs/db/src/comments.gen.ts',
  'libs/contract/src/permissions.gen.ts',
  'apps/api/src/composition/modules.gen.ts',
  'apps/api/src/composition/scope-strategy.gen.ts',
  'apps/api/src/composition/scope-mode.gen.ts',
  externalOutput,
  aiNavigationOutput,
  'apps/api/src/composition/table-components.gen.ts',
] as const

/** 模块清单仅用于模板仓，数据库守卫也由派生工程按已安装模块生成。 */
export const templateOutputPaths = {
  modules: 'scripts/template/modules.gen.mjs',
  guards: 'libs/db/src/sql/initial-guards.gen.sql',
} as const

/** 模板仓库的生成输入：提交前必须与产物一同暂存，否则暂存区可以是「旧模板 + 新产物」。 */
export const templateSourcePaths = {
  guards: 'libs/db/src/sql/initial-guards.sql',
} as const

/**
 * 模块命名空间约定（`{id}` 由模块 id 代入）：命中即代表文件归该模块私有。
 * 双向断言依赖它把「哪些路径应该由模块声明」机械化，而不是再抄一份手写 glob。
 */
export const moduleNamespaceConventions = [
  'apps/api/src/features/{id}/**',
  'libs/contract/src/domains/{id}/**',
  'libs/db/src/schema/{id}*.ts',
  'apps/api/src/features/**/{id}.ts',
  'apps/api/src/shared/{id}-*.ts',
  'apps/api/src/infra/{id}*.ts',
  'apps/api/src/http/{id}-*.ts',
  'apps/api/src/http/plugins/{id}.plugin*.ts',
  'apps/admin/src/app/modules/{id}.installed.ts',
  'apps/admin/src/features/{id}/**',
  'apps/admin/src/features/{id}-*/**',
  'apps/admin/src/components/{id}-*/**',
  'apps/admin/src/features/system/{id}/**',
  'apps/admin/src/features/system/{id}-*/**',
  'apps/admin/src/routes/_authenticated/*/{id}.tsx',
  'apps/admin/e2e/{id}-*.spec.ts',
  'scripts/{id}-eval*',
] as const

const header = '// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。'
const codegenOptions = { singleQuotes: true }
const segmentPattern = /^[a-z][a-z0-9-]*$/
const identifierPattern = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u
const featureFiles = [
  'logic.ts',
  'repo.ts',
  'service.ts',
  'router.ts',
  'tasks.ts',
  'external.ts',
  'proposal.ts',
  'agent.ts',
  'agent.ts.example',
  'ai.ts',
  'ai.ts.example',
  'ai.repo.ts',
  'ai.logic.ts',
  'ai.service.ts',
  'module.ts',
  'mcp.ts',
  'provisioning.ts',
  'ports.ts',
  'queries.ts',
  'notifications.ts',
  'scope-strategy.ts',
  'README.md',
]

const workspaceLocks = new Map<string, Promise<unknown>>()

interface Slice {
  readonly relPath: string
  readonly key: string
  readonly files: ReadonlySet<string>
  readonly manifest?: ReturnType<typeof parseManifest>
  readonly skills?: readonly BusinessSkill[]
}

interface BusinessSkill {
  readonly external: boolean
  readonly name: string
  readonly description: string
  readonly requiredTools: readonly string[]
  readonly body: string
  readonly version: string
}

interface RegistryFile {
  readonly path: string
  readonly content: string
}

interface RegistryCheckResult {
  readonly ok: boolean
  readonly driftedFiles: readonly string[]
  readonly files: readonly string[]
}

interface RegistryWriteResult extends RegistryCheckResult {
  readonly ok: true
  readonly changedFiles: readonly string[]
  readonly driftedFiles: readonly []
}

export class RegistryValidationError extends Error {
  readonly violations: readonly string[]

  constructor(violations: readonly string[]) {
    super(
      ['注册表源文件校验失败：', ...violations.map((violation) => `  - ${violation}`)].join('\n'),
    )
    this.name = 'RegistryValidationError'
    this.violations = violations
  }
}

function compareAscii(a: string, b: string): number {
  if (a < b) {
    return -1
  }
  return a > b ? 1 : 0
}

function pascalCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function routeKey(leaf: string): string {
  const [first = '', ...rest] = leaf.split('-')
  return first + rest.map(pascalCase).join('')
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function normalizeEol(content: string): string {
  return content.replaceAll('\r\n', '\n')
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (!isMissing(error)) {
      throw error
    }
    return undefined
  }
}

function serializeByWorkspace<T>(rootDir: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(rootDir)
  const previous = workspaceLocks.get(key) ?? Promise.resolve()
  const run = previous.then(task)
  const tracked = run
    // oxlint-disable-next-line verluma/no-empty-catch -- 队列尾指针仅用于串行等待，真实异常由调用方持有的 run 抛出
    .catch(() => undefined)
    .finally(() => {
      if (workspaceLocks.get(key) === tracked) {
        workspaceLocks.delete(key)
      }
    })
  workspaceLocks.set(key, tracked)
  return run
}

function parseScopes(file: ts.SourceFile | undefined, violations: string[]): string[] {
  if (!file) {
    return []
  }
  const path = registrySourcePaths.scopes
  const declarations = exportedConstants(file).filter(
    (d) => ts.isIdentifier(d.name) && d.name.text === 'SCOPE_DEFINITIONS',
  )
  const init = declarations[0]?.initializer
  const assertion = init && ts.isSatisfiesExpression(init) ? init.expression : init
  if (
    declarations.length !== 1 ||
    !assertion ||
    !ts.isAsExpression(assertion) ||
    !ts.isTypeReferenceNode(assertion.type) ||
    !ts.isIdentifier(assertion.type.typeName) ||
    assertion.type.typeName.text !== 'const' ||
    !ts.isObjectLiteralExpression(assertion.expression)
  ) {
    violations.push(`${path}：应声明 SCOPE_DEFINITIONS = { ... } as const。`)
    return []
  }
  const scopes = new Set<string>()
  const types = new Set<string>()
  for (const prop of assertion.expression.properties) {
    const name =
      ts.isPropertyAssignment(prop) && (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))
        ? prop.name.text
        : ''
    if (!identifierPattern.test(name) || name === '__proto__') {
      violations.push(`${path}：作用域名称必须是有效的标识符。`)
    } else if (scopes.has(name)) {
      violations.push(`${path}：重复声明作用域「${name}」。`)
    } else if (types.has(pascalCase(name))) {
      violations.push(`${path}：导出类型名「${pascalCase(name)}Contract」冲突。`)
    }
    scopes.add(name)
    types.add(pascalCase(name))
  }
  if (!scopes.size) {
    violations.push(`${path}：SCOPE_DEFINITIONS 至少需要声明一个作用域。`)
  }
  return [...scopes]
}

async function readDirectory(rootDir: string, path: string, violations: string[]) {
  try {
    return await readdir(join(rootDir, path), { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) {
      throw error
    }
    violations.push(`${path}：目录不存在。`)
    return undefined
  }
}

function validateSegment(path: string, name: string, violations: string[]) {
  if (!segmentPattern.test(name)) {
    violations.push(`${path}：目录名必须匹配 /^[a-z][a-z0-9-]*$/。`)
  }
}

/** 仅接受仓库审查的单文件说明和固定的单行 YAML 字段，禁止跟随链接或打包脚本。 */
async function readBusinessSkills(rootDir: string, path: string, violations: string[]) {
  const dirs = (await readDirectory(rootDir, path, violations)) ?? []
  if (!dirs.length) {
    violations.push(`${path}：至少需要一个技能目录。`)
  }
  const skills = await Promise.all(
    dirs.map(async (dir): Promise<BusinessSkill | undefined> => {
      const folder = `${path}/${dir.name}`
      if (
        !dir.isDirectory() ||
        dir.name.length > 64 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(dir.name)
      ) {
        violations.push(`${folder}：业务技能目录只允许小写字母、数字和单个连接符，最长 64 个字符。`)
        return
      }
      const files = await readDirectory(rootDir, folder, violations)
      if (files?.length !== 1 || files[0]?.name !== 'SKILL.md' || !files[0].isFile()) {
        violations.push(`${folder}：业务技能只允许一个常规文件 SKILL.md。`)
        return
      }
      const file = `${folder}/SKILL.md`
      const source = normalizeEol(await readFile(join(rootDir, file), 'utf8'))
      const [start, name, summary, metadata, state, tools, ...lines] = source.split('\n')
      const external = lines[0] === '  verluma-external: true'
      if (external) {
        lines.shift()
      }
      const end = lines.shift()
      const description = summary?.match(/^description: (.+)$/)?.[1]?.trim()
      const status = state?.match(/^  verluma-status: (enabled|disabled)$/)?.[1]
      const requiredTools = tools
        ?.match(/^  verluma-requires: ([a-zA-Z][\w-]*(?: [a-zA-Z][\w-]*)*)$/)?.[1]
        ?.split(' ')
      const body = lines.join('\n').trim()
      if (
        start !== '---' ||
        name !== `name: ${dir.name}` ||
        !description ||
        description.length > 1024 ||
        metadata !== 'metadata:' ||
        !status ||
        !requiredTools ||
        end !== '---' ||
        !body ||
        body.length > 4096
      ) {
        violations.push(
          `${file}：依次声明与目录同名的 name、单行 description 和 metadata 下的 verluma-status、verluma-requires，可选 verluma-external: true，正文限 1 至 4096 字符。`,
        )
        return
      }
      if (status === 'disabled') {
        return
      }
      const version = createHash('sha256').update(source).digest('hex')
      return { name: dir.name, description, requiredTools, body, version, external }
    }),
  )
  return skills.filter((skill) => skill !== undefined).sort((a, b) => compareAscii(a.name, b.name))
}

async function scanSlices(
  rootDir: string,
  kind: 'domains' | 'features',
  read: ReadSources,
  scopes: readonly string[],
  violations: string[],
): Promise<Slice[]> {
  const sourcePath = registrySourcePaths[kind]
  const isDomain = kind === 'domains'
  const scopeFiles = scopes.map((scope) => `${scope}.ts`)
  const allowed = isDomain ? ['schema.ts', 'permissions.ts', ...scopeFiles] : featureFiles
  const allowedLabel = [...allowed, '*.test.ts', '*.property.test.ts'].join('、')
  const replacement = isDomain
    ? 'domains.gen.ts'
    : 'routers.gen.ts / tasks.gen.ts / ai-capabilities.gen.ts'

  function validateFiles(path: string, files: readonly Dirent[]) {
    for (const file of files) {
      const filePath = `${path}/${file.name}`
      if (file.name === 'index.ts') {
        violations.push(`${filePath}：禁止使用胶水文件 index.ts，聚合入口由 ${replacement} 生成。`)
      } else if (
        !file.isFile() ||
        (!allowed.includes(file.name) && !file.name.endsWith('.test.ts'))
      ) {
        violations.push(`${filePath}：只允许以下常规文件：${allowedLabel}。`)
      }
    }
  }

  async function visit(relPath: string, name: string, depth: number): Promise<Slice[]> {
    const path = `${sourcePath}/${relPath}`
    validateSegment(path, name, violations)
    const entries = await readDirectory(rootDir, path, violations)
    if (entries === undefined) {
      return []
    }
    if (entries.length === 0) {
      violations.push(`${path}：不允许空目录。`)
      return []
    }
    const files = entries.filter((entry) => !entry.isDirectory())
    const manifestPath = path + '/module.ts'
    const source =
      !isDomain && files.some((entry) => entry.isFile() && entry.name === 'module.ts')
        ? (await read([manifestPath], violations)).get(manifestPath)
        : undefined
    const manifest = source && parseManifest(source, manifestPath, name)
    const assets = manifest?.registry.assetDirectories ?? []
    for (const asset of assets) {
      if (!entries.some((entry) => entry.isDirectory() && entry.name === asset)) {
        violations.push(`${manifestPath}：缺少声明的资源目录 ${asset}。`)
      }
    }
    const hasSkills =
      !isDomain &&
      (manifest?.registry.provider === 'external' ||
        files.some((entry) => ['ai.ts', 'agent.ts'].includes(entry.name) && entry.isFile())) &&
      entries.some((entry) => entry.name === 'skills' && entry.isDirectory())
    const dirs = entries.filter(
      (entry) =>
        entry.isDirectory() &&
        !(hasSkills && entry.name === 'skills') &&
        !assets.includes(entry.name),
    )
    validateFiles(path, files)
    if (dirs.length > 0) {
      if (files.length > 0) {
        violations.push(`${path}：不允许文件与子目录混放。`)
      }
      if (depth === 2) {
        for (const dir of dirs) {
          const childPath = `${path}/${dir.name}`
          validateSegment(childPath, dir.name, violations)
          violations.push(`${childPath}：目录深度不得超过两层。`)
        }
        return []
      }
      const groups = await Promise.all(
        dirs.map((dir) => visit(`${relPath}/${dir.name}`, dir.name, depth + 1)),
      )
      return groups.flat()
    }

    const fileNames = new Set(files.filter((file) => file.isFile()).map((file) => file.name))
    if (isDomain) {
      if (!fileNames.has('schema.ts')) {
        violations.push(`${path}：缺少必需的 schema.ts。`)
      }
    }
    const skills = hasSkills
      ? await readBusinessSkills(rootDir, `${path}/skills`, violations)
      : undefined
    return [{ relPath, key: routeKey(name), files: fileNames, skills, manifest }]
  }

  const entries = await readDirectory(rootDir, sourcePath, violations)
  const scans = await Promise.all(
    (entries ?? []).map(async (entry) => {
      if (entry.isDirectory()) {
        return !isDomain && entry.name.startsWith('_') ? [] : visit(entry.name, entry.name, 1)
      }
      if (entry.name === 'index.ts') {
        validateFiles(sourcePath, [entry])
      } else if (isDomain || !entry.isFile() || !entry.name.endsWith('.test.ts')) {
        violations.push(`${sourcePath}/${entry.name}：根目录不允许此文件。`)
      }
      return []
    }),
  )
  const slices = scans.flat().sort((a, b) => compareAscii(a.relPath, b.relPath))

  const byKey = new Map<string, string>()
  for (const { key, relPath } of slices) {
    const previous = byKey.get(key)
    if (previous === undefined) {
      byKey.set(key, relPath)
    } else {
      violations.push(`${sourcePath}：路由键「${key}」冲突（${previous}、${relPath}）。`)
    }
  }
  return slices
}

function renderImport(source: string, names: ESMImport[]): string {
  const statement = genImport(source, names, codegenOptions).slice(0, -1)
  if (statement.length <= 100 || names.length === 1) {
    return statement
  }
  return statement.replace(
    / \{ (.*) \} from /,
    (_, specifiers: string) => ` {\n  ${specifiers.split(', ').join(',\n  ')},\n} from `,
  )
}

function renderObject(entries: [string, string][], indent = ''): string {
  return genObjectFromRawEntries(entries, indent).replace(/(\n *\})$/, ',$1')
}

function renderFile(...sections: string[][]): string {
  return (
    [header, ...sections.filter((lines) => lines.length > 0).map((lines) => lines.join('\n'))].join(
      '\n\n',
    ) + '\n'
  )
}

function hasScope(domain: Slice, scope: string): boolean {
  return domain.files.has(`${scope}.ts`)
}

/**
 * 为 `(domain, scope)` 分配文件内绝对唯一的导入绑定名：
 * 域路由键由 kebab-case 转来不含下划线，用 `_` 分隔域与作用域，并在极端作用域含下划线时自动加序号兜底。
 */
function createAliasAllocator(reserved: ReadonlySet<string> = new Set()) {
  const used = new Set(reserved)
  return (base: string): string => {
    let candidate = base
    let suffix = 2
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`
      suffix += 1
    }
    used.add(candidate)
    return candidate
  }
}

function generateDomains(scopes: readonly string[], domains: readonly Slice[]): string {
  const reserved = new Set<string>([
    'CONTRACT_ROUTERS',
    'ContractScope',
    ...scopes.flatMap((scope) => [`${scope}Contract`, `${pascalCase(scope)}Contract`]),
  ])
  const allocate = createAliasAllocator(reserved)
  const aliases = new Map<string, string>()

  const contractImports = domains.flatMap((domain) =>
    scopes
      .filter((scope) => hasScope(domain, scope))
      .map((scope) => {
        const alias = allocate(`${domain.key}_${scope}`)
        aliases.set(`${domain.relPath}:${scope}`, alias)
        return renderImport(`./domains/${domain.relPath}/${scope}.ts`, [
          { name: 'contract', as: alias },
        ])
      }),
  )

  const routerEntries = scopes.map((scope): [string, string] => [scope, `${scope}Contract`])

  return renderFile(
    [renderImport('./scopes.ts', ['type ContractScope'])],
    contractImports,
    domains.map(({ relPath }) =>
      genExport(`./domains/${relPath}/schema.ts`, '*', codegenOptions).slice(0, -1),
    ),
    ...scopes.map((scope) => {
      const name = `${scope}Contract`
      const entries = domains
        .filter((domain) => hasScope(domain, scope))
        .map((domain): [string, string] => [
          domain.key,
          aliases.get(`${domain.relPath}:${scope}`) ?? `${domain.key}_${scope}`,
        ])
      // 显式列出各域类型，让编辑器补全单个领域时按需解析契约。
      const typeName = pascalCase(name)
      const fields = entries.map(([key, alias]): [string, string] => [key, `typeof ${alias}`])
      return [
        `export type ${typeName} = ${renderObject(fields)}`,
        `export const ${name}: ${typeName} = ${renderObject(entries)}`,
      ]
    }),
    [
      '/** 各契约作用域对应的聚合 router（与 scopes.ts 声明顺序保持单一真理源） */',
      `export const CONTRACT_ROUTERS = ${renderObject(routerEntries)} as const satisfies Record<ContractScope, Record<string, unknown>>`,
    ],
  )
}

function generateRouters(scopes: readonly string[], domains: readonly Slice[]): string {
  const reserved = new Set<string>([
    'implement',
    'Router',
    'AppRouterContext',
    'ContractScope',
    'createAppRouters',
    ...scopes.flatMap((scope) => [`${scope}Contract`, `${scope}Impl`]),
  ])
  const allocate = createAliasAllocator(reserved)
  const aliases = new Map<string, string>()

  const imports = domains
    .filter((domain) => scopes.some((scope) => hasScope(domain, scope)))
    .map((domain) =>
      renderImport(
        `#features/${domain.relPath}/router`,
        scopes
          .filter((scope) => hasScope(domain, scope))
          .map((scope) => {
            const alias = allocate(`${domain.key}_${scope}Router`)
            aliases.set(`${domain.relPath}:${scope}`, alias)
            return {
              name: `${scope}Router`,
              as: alias,
            }
          }),
      ),
    )
  const implementations = scopes.map(
    (scope) => `  const ${scope}Impl = implement(${scope}Contract).$context<AppRouterContext>()`,
  )
  const entries = scopes.map((scope): [string, string] => {
    const routers = domains
      .filter((domain) => hasScope(domain, scope))
      .map((domain): [string, string] => [
        domain.key,
        aliases.get(`${domain.relPath}:${scope}`) ?? `${domain.key}_${scope}Router`,
      ])
    return [scope, `${scope}Impl.router(${renderObject(routers, '    ')})`]
  })
  return renderFile(
    [renderImport('@orpc/server', ['implement', 'type Router'])],
    [
      ...imports,
      renderImport('#shared/router-context', ['type AppRouterContext']),
      renderImport('@verluma/contract', [
        ...scopes.map((scope) => `${scope}Contract`),
        'type ContractScope',
      ]),
    ],
    [
      'export function createAppRouters() {',
      ...implementations,
      '',
      `  return ${renderObject(entries, '  ')} satisfies Record<ContractScope, Router<AppRouterContext>>`,
      '}',
    ],
  )
}

function generateTasks(features: readonly Slice[]): string {
  const tasks = features.filter((feature) => feature.files.has('tasks.ts'))
  const allocate = createAliasAllocator(new Set(['createFeatureHatchetTasks']))
  const entries = tasks.map(({ key, relPath }) => ({
    relPath,
    alias: allocate(`create_${key}_tasks`),
  }))
  const calls = entries.map(({ alias }) => `...${alias}()`)
  const inlineReturn = `  return [${calls.join(', ')}] as const`
  const returnLine =
    inlineReturn.length <= 100
      ? inlineReturn
      : `  return ${genArrayFromRaw(calls, '  ').replace(/(\n *\])$/, ',$1')} as const`
  return renderFile(
    entries.map(({ alias, relPath }) =>
      renderImport(`#features/${relPath}/tasks`, [{ name: 'createTasks', as: alias }]),
    ),
    ['export function createFeatureHatchetTasks() {', returnLine, '}'],
  )
}

type PermissionKinds = ReadonlyMap<string, boolean | undefined>

function checkFields(
  path: string,
  properties: ReadonlyMap<string, ts.Expression>,
  required: string[],
  optional: string[] = [],
) {
  for (const key of properties.keys()) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw new RegistryValidationError([`${path}：未开放字段 ${key}。`])
    }
  }
  for (const key of required) {
    if (!properties.has(key)) {
      throw new RegistryValidationError([`${path}：必须显式声明 ${key}。`])
    }
  }
}

function literalBoolean(value: ts.Expression | undefined) {
  const kind = value && unwrapExpression(value).kind
  return kind === ts.SyntaxKind.TrueKeyword
    ? true
    : kind === ts.SyntaxKind.FalseKeyword
      ? false
      : undefined
}

function importsValue(file: ts.SourceFile, source: string, name: string) {
  return file.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== source ||
      statement.importClause?.phaseModifier !== undefined
    ) {
      return false
    }
    const bindings = statement.importClause?.namedBindings
    return (
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (item) =>
          !item.isTypeOnly &&
          item.name.text === name &&
          (item.propertyName ?? item.name).text === name,
      )
    )
  })
}

function parseAgentQuery(
  file: ts.SourceFile,
  declaration: ts.VariableDeclaration,
  permissions: PermissionKinds,
  names: Set<string>,
) {
  const path = file.fileName
  const value = declaration.initializer
  const call = value && unwrapExpression(value)
  const arg =
    call &&
    ts.isCallExpression(call) &&
    call.arguments.length === 1 &&
    unwrapExpression(call.arguments[0]!)
  if (
    !ts.isIdentifier(declaration.name) ||
    !call ||
    !ts.isCallExpression(call) ||
    !ts.isIdentifier(call.expression) ||
    !['defineAgentQuery', 'defineAgentList'].includes(call.expression.text) ||
    !importsValue(file, '#shared/agent-query', call.expression.text) ||
    !arg ||
    !ts.isObjectLiteralExpression(arg)
  ) {
    throw new RegistryValidationError([
      `${path}：须直接导出 defineAgentQuery 或 defineAgentList 声明。`,
    ])
  }
  const paged = call.expression.text === 'defineAgentList'
  const props = literalProperties(file, arg, ['execute'])
  checkFields(
    path,
    props,
    ['name', 'description', 'shape', 'output', 'required', 'execute'],
    [
      'external',
      'resource',
      'externalAdapter',
      'externalScope',
      'currentTurnOnly',
      paged ? 'embeddedOnly' : 'nullable',
    ],
  )
  const action = unwrapExpression(props.get('required')!)
  const required = ts.isStringLiteral(action)
    ? [action.text]
    : ts.isArrayLiteralExpression(action) && action.elements.length === 2
      ? action.elements.map((item) => (ts.isStringLiteral(item) ? item.text : ''))
      : []
  if (
    !required.length ||
    new Set(required).size !== required.length ||
    required.some((id) => permissions.get(id) !== false)
  ) {
    throw new RegistryValidationError([
      `${path}：required 须为已安装模块的固定读权限，关联查询须声明两端不同的读权限。`,
    ])
  }
  const output = unwrapExpression(props.get('output')!)
  if (!ts.isObjectLiteralExpression(output) || output.properties.length === 0) {
    throw new RegistryValidationError([
      `${path}：output 须为非空对象字面量，逐项列出允许出站的字段。`,
    ])
  }
  const fields = literalProperties(file, output)
  if (fields.has('__proto__') || fields.has('')) {
    throw new RegistryValidationError([`${path}：output 包含无效字段名。`])
  }
  if (fields.has('items')) {
    throw new RegistryValidationError([
      `${path}：分页 items 需要在 defineAgentList 中逐项声明行投影。`,
    ])
  }
  const local = props.get('embeddedOnly')
  const embeddedOnly = local && unwrapExpression(local)
  let localFields: string[] = []
  if (embeddedOnly) {
    if (ts.isObjectLiteralExpression(embeddedOnly)) {
      localFields = [...literalProperties(file, embeddedOnly).keys()]
    }
    if (
      !localFields.length ||
      localFields.some((key) => !key || key === '__proto__' || key === 'items' || fields.has(key))
    ) {
      throw new RegistryValidationError([
        `${path}：embeddedOnly 须为非空且不与 output 重复的行字段白名单。`,
      ])
    }
  }
  for (const key of ['nullable', 'currentTurnOnly']) {
    if (props.has(key) && literalBoolean(props.get(key)) !== true) {
      throw new RegistryValidationError([`${path}：${key} 只允许显式声明为 true。`])
    }
  }
  const external = literalBoolean(props.get('external'))
  if (props.has('external') && external === undefined) {
    throw new RegistryValidationError([`${path}：external 须为布尔字面量。`])
  }
  const tool = unwrapExpression(props.get('name')!)
  const name = ts.isStringLiteral(tool) ? tool.text : undefined
  if (name !== undefined) {
    if (names.has(name)) {
      throw new RegistryValidationError([`${path}：内置或外部工具重名：${name}。`])
    }
    names.add(name)
  }
  let externalAdapter: string | undefined
  let externalScope: string | undefined
  let auditResource: string | undefined
  if (external) {
    const value = props.get('resource')
    const resource = value && unwrapExpression(value)
    if (!resource || !ts.isStringLiteral(resource) || !/^[a-z][a-z0-9_]*$/.test(resource.text)) {
      throw new RegistryValidationError([`${path}：外部查询须显式声明审计资源 resource。`])
    }
    auditResource = resource.text
    if (!name || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name)) {
      throw new RegistryValidationError([`${path}：外部查询 name 须为固定的工具名。`])
    }
    const adapter = props.get('externalAdapter')
    if (adapter) {
      const id = unwrapExpression(adapter)
      if (!ts.isStringLiteral(id) || !segmentPattern.test(id.text)) {
        throw new RegistryValidationError([`${path}：externalAdapter 须为固定模块名。`])
      }
      externalAdapter = id.text
    }
    const scope = props.get('externalScope')
    if (scope) {
      const id = unwrapExpression(scope)
      if (!paged || !ts.isStringLiteral(id) || id.text !== required[0]!.split(':')[0] + ':list') {
        throw new RegistryValidationError([
          `${path}：externalScope 仅支持首个读权限对应领域的 :list 追加范围。`,
        ])
      }
      externalScope = id.text
    }
  } else if (props.has('resource') || props.has('externalAdapter') || props.has('externalScope')) {
    throw new RegistryValidationError([
      `${path}：只有外部查询可声明 resource、externalAdapter 或 externalScope。`,
    ])
  }
  return {
    binding: declaration.name.text,
    name,
    paged,
    required,
    fields: [...fields.keys()],
    embeddedOnly: localFields,
    currentTurnOnly: props.has('currentTurnOnly'),
    external: external === true,
    resource: auditResource,
    externalAdapter,
    externalScope,
  }
}

function featureQueries(
  feature: Slice,
  declarations: ReadonlyMap<string, ts.SourceFile>,
  permissions: PermissionKinds,
  names: Set<string>,
) {
  if (!feature.files.has('agent.ts')) {
    return []
  }
  const file = `${registrySourcePaths.features}/${feature.relPath}/agent.ts`
  const source = declarations.get(file)!
  const queries = exportedConstants(source)
  if (!queries.length) {
    throw new RegistryValidationError([
      `${file}：请至少导出一项 defineAgentQuery 或 defineAgentList 声明。`,
    ])
  }
  return queries.map((query) => parseAgentQuery(source, query, permissions, names))
}

function agentQueries(
  features: readonly Slice[],
  declarations: ReadonlyMap<string, ts.SourceFile>,
  permissions: PermissionKinds,
) {
  const names = new Set(['readBusinessSkill'])
  return features
    .flatMap((feature) =>
      featureQueries(feature, declarations, permissions, names).map((query) => ({
        file: `${registrySourcePaths.features}/${feature.relPath}/agent.ts`,
        path: `#features/${feature.relPath}/agent`,
        ...query,
      })),
    )
    .map((query, i) => ({ ...query, alias: `agentQuery${i}` }))
}

function queryImports(queries: ReturnType<typeof agentQueries>) {
  return [...Map.groupBy(queries, (q) => q.path)].map(([path, declarations]) =>
    renderImport(
      path,
      declarations.map(({ binding, alias }) => ({ name: binding, as: alias })),
    ),
  )
}

function skillDefinitions(skills: readonly BusinessSkill[]) {
  const names = new Set<string>()
  return skills.map(({ name, description, requiredTools, body, version }) => {
    if (names.has(name)) {
      throw new RegistryValidationError([`业务技能重复注册：${name}`])
    }
    names.add(name)
    return { name, description, requiredTools, body, version }
  })
}

function generateAiCapabilities(
  features: readonly Slice[],
  queries: ReturnType<typeof agentQueries>,
  crudPaths: ReadonlySet<string>,
): string {
  const capabilities = features.filter((feature) => feature.files.has('ai.ts'))
  const allocate = createAliasAllocator(new Set(['createFeatureAiCapabilities']))
  const entries = capabilities.map(({ key, relPath }) => ({
    relPath,
    alias: allocate(`create_${key}_aiCapabilities`),
  }))
  const crud = entries.filter(({ relPath }) => crudPaths.has(relPath)).map(({ alias }) => alias)
  const calls = entries.map(({ alias }) => `${alias}()`)
  const relation = ({ paged, required }: (typeof queries)[number]) => paged && required.length === 2
  if (queries.length) {
    const tools = queries.map((query) => {
      const { alias } = query
      return relation(query)
        ? `...defineAiRelation({ from: ${alias}.required[0], to: ${alias}.required[1], forward: ${alias} })`
        : `defineReadTool(${alias})`
    })
    calls.push(`{ skills: [], readTools: [${tools.join(', ')}] }`)
  }
  const skills = skillDefinitions(
    features.flatMap((f) => (f.manifest?.registry.provider === 'external' ? [] : (f.skills ?? []))),
  )
  if (skills.length) {
    calls.push(`{ skills: ${JSON.stringify(skills)} }`)
  }
  const inlineReturn = `  return [${calls.join(', ')}] as const`
  const returnLine =
    inlineReturn.length <= 100
      ? inlineReturn
      : `  return ${genArrayFromRaw(calls, '  ').replace(/(\n *\])$/, ',$1')} as const`
  return renderFile(
    [
      ...(queries.some((query) => !relation(query))
        ? [renderImport('#shared/ai/capability-types', [{ name: 'defineReadTool' }])]
        : []),
      ...(queries.some(relation)
        ? [renderImport('#shared/ai/relation', [{ name: 'defineAiRelation' }])]
        : []),
      ...queryImports(queries),
      ...entries.map(({ alias, relPath }) =>
        renderImport(`#features/${relPath}/ai`, [{ name: 'createAiCapabilities', as: alias }]),
      ),
    ],
    [
      'export function createFeatureAiCapabilities() {',
      returnLine,
      '}',
      `export const crudAiFactories = [${crud.join(', ')}] as const`,
    ],
  )
}

interface ParsedAiPage {
  readonly crudForm?: { permission: string; input: readonly string[] }
  readonly pathname: string
  readonly permission: string
  readonly selectionPermission?: string
  readonly search: readonly ('keyword' | 'status')[]
}

function findCreateAiCapabilitiesReturn(
  file: ts.SourceFile,
): ts.ObjectLiteralExpression | undefined {
  for (const stmt of file.statements) {
    const isExportedFn =
      ts.isFunctionDeclaration(stmt) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      stmt.name?.text === 'createAiCapabilities'
    if (isExportedFn && stmt.body) {
      const ret = stmt.body.statements.find(ts.isReturnStatement)
      const expr = ret?.expression && unwrapExpression(ret.expression)
      return expr && ts.isObjectLiteralExpression(expr) ? expr : undefined
    }
  }
  const exported = exportedConstants(file).find(
    (d) => ts.isIdentifier(d.name) && d.name.text === 'createAiCapabilities',
  )
  const init = exported?.initializer && unwrapExpression(exported.initializer)
  if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
    const expr = ts.isBlock(init.body)
      ? init.body.statements.find(ts.isReturnStatement)?.expression
      : init.body
    const obj = expr && unwrapExpression(expr)
    return obj && ts.isObjectLiteralExpression(obj) ? obj : undefined
  }
  return undefined
}

function validatePageForm(
  file: ts.SourceFile,
  value: ts.Expression,
  pagePermission: string,
  permissions: PermissionKinds,
) {
  const form = unwrapExpression(value)
  const local = ts.isIdentifier(form)
    ? file.statements
        .filter(ts.isVariableStatement)
        .filter((s) => (s.declarationList.flags & ts.NodeFlags.Const) !== 0)
        .flatMap((s) => s.declarationList.declarations)
        .find((d) => ts.isIdentifier(d.name) && d.name.text === form.text)?.initializer
    : form
  const object = local && unwrapExpression(local)
  if (!object || !ts.isObjectLiteralExpression(object)) {
    throw new RegistryValidationError([`${file.fileName}：pages.form 须为对象字面量或同文件常量。`])
  }
  const props = literalProperties(file, object, ['prepare', 'verify'])
  checkFields(file.fileName, props, ['permission', 'description', 'schema', 'prepare', 'verify'])
  const write = unwrapExpression(props.get('permission')!)
  if (
    !ts.isStringLiteral(write) ||
    permissions.get(write.text) !== true ||
    write.text.split(':')[0] !== pagePermission.split(':')[0]
  ) {
    throw new RegistryValidationError([
      `${file.fileName}：pages.form.permission 须为同一资源已声明的写权限。`,
    ])
  }
}

function parseCrudPage(
  file: ts.SourceFile,
  domain: string,
  permissions: PermissionKinds,
): ParsedAiPage | undefined {
  const value = exportedConstants(file).find(
    (d) => ts.isIdentifier(d.name) && d.name.text === 'createAiCapabilities',
  )?.initializer
  const call = value && unwrapExpression(value)
  if (!call || !ts.isCallExpression(call)) {
    return undefined
  }
  const path = file.fileName
  const fail = (reason: string): never => {
    throw new RegistryValidationError([`${path}：${reason}。`])
  }
  const object = (node: ts.Expression | undefined) => {
    if (!node || !ts.isObjectLiteralExpression(node)) {
      return fail('CRUD 能力须使用对象字面量')
    }
    return literalProperties(file, node, ['execute', 'check'])
  }
  if (
    !importsValue(file, '#shared/ai/crud', 'defineCrudAi') ||
    !ts.isIdentifier(call.expression) ||
    call.expression.text !== 'defineCrudAi' ||
    call.arguments.length !== 1
  ) {
    return fail('须导出 createAiCapabilities = defineCrudAi({ ... })')
  }
  const props = object(call.arguments[0])
  checkFields(
    path,
    props,
    ['pathname', 'title', 'permission'],
    ['fields', 'search', 'one', 'list', 'form'],
  )
  const pathname = props.get('pathname')!
  const permission = props.get('permission')!
  if (
    !ts.isStringLiteral(pathname) ||
    !pathname.text.startsWith('/') ||
    !ts.isStringLiteral(permission) ||
    permissions.get(permission.text) !== false
  ) {
    return fail('须显式声明路径与已安装模块的读权限')
  }
  const fields = (map: ReadonlyMap<string, ts.Expression>, key: string) => {
    const list = stringList(map, key, path)
    if (
      !list?.length ||
      new Set(list).size !== list.length ||
      list.some(
        (field) =>
          !identifierPattern.test(field) ||
          ['__proto__', 'constructor', 'prototype'].includes(field),
      )
    ) {
      return fail(`${key} 须为非空且无重复的字段白名单`)
    }
    return list
  }
  const search = (stringList(props, 'search', path) ?? []).map((name) =>
    name === 'keyword' || name === 'status' ? name : fail('search 只支持 keyword 和 status'),
  )
  if (props.has('one') || props.has('list')) {
    fields(props, 'fields')
  }
  let crudForm: ParsedAiPage['crudForm']
  for (const kind of ['one', 'list', 'form']) {
    if (!props.has(kind)) {
      continue
    }
    const item = object(props.get(kind))
    const contract = item.get('contract')
    if (
      !contract ||
      !ts.isPropertyAccessExpression(contract) ||
      !ts.isPropertyAccessExpression(contract.expression) ||
      contract.expression.name.text !== domain ||
      !ts.isIdentifier(contract.expression.expression) ||
      contract.expression.expression.text !== 'adminContract' ||
      !importsValue(file, '@verluma/contract', 'adminContract')
    ) {
      return fail(`${kind} 须引用本切片 adminContract.${domain} 的契约`)
    }
    if (kind !== 'form') {
      checkFields(
        path,
        item,
        ['contract', 'name', 'execute'],
        kind === 'one' ? ['description', 'input'] : ['description'],
      )
      if (kind === 'one') {
        fields(item, 'input')
      }
      continue
    }
    checkFields(
      path,
      item,
      ['contract', 'permission', 'read', 'input', 'identity'],
      ['check', 'description'],
    )
    const write = item.get('permission')!
    if (
      !ts.isStringLiteral(write) ||
      permissions.get(write.text) !== true ||
      write.text.split(':')[0] !== permission.text.split(':')[0]
    ) {
      return fail('form.permission 须为同一资源的写权限')
    }
    const input = fields(item, 'input')
    if (stringList(item, 'identity', path)?.some((key) => !input.includes(key))) {
      return fail('identity 必须在 input 白名单中')
    }
    crudForm = { permission: write.text, input }
  }
  return { pathname: pathname.text, permission: permission.text, search, crudForm }
}

function parseAiPages(
  file: ts.SourceFile,
  path: string,
  permissions: PermissionKinds,
): ParsedAiPage[] {
  const obj = findCreateAiCapabilitiesReturn(file)
  if (!obj) {
    return []
  }
  const pagesExpr = literalProperties(file, obj).get('pages')
  const pagesArray = pagesExpr && unwrapExpression(pagesExpr)
  if (!pagesArray) {
    return []
  }
  if (!ts.isArrayLiteralExpression(pagesArray)) {
    throw new RegistryValidationError([`${path}：pages 须为数组字面量。`])
  }
  return pagesArray.elements.map((element) => {
    const item = unwrapExpression(element)
    if (!ts.isObjectLiteralExpression(item)) {
      throw new RegistryValidationError([`${path}：pages 元素须为对象字面量。`])
    }
    const props = literalProperties(file, item)
    checkFields(
      path,
      props,
      ['pathname', 'title', 'permission'],
      ['search', 'observedFilters', 'selectionPermission', 'filterVisibleSelectionIds', 'form'],
    )
    const pathnameExpr = props.get('pathname')
    const permissionExpr = props.get('permission')
    const pathnameNode = pathnameExpr && unwrapExpression(pathnameExpr)
    const permissionNode = permissionExpr && unwrapExpression(permissionExpr)
    if (
      !pathnameNode ||
      !ts.isStringLiteral(pathnameNode) ||
      !permissionNode ||
      !ts.isStringLiteral(permissionNode)
    ) {
      throw new RegistryValidationError([
        `${path}：pages 条目的 pathname 和 permission 须为字符串字面量。`,
      ])
    }
    if (permissions.get(permissionNode.text) !== false) {
      throw new RegistryValidationError([`${path}：pages.permission 须为已安装模块声明的读权限。`])
    }
    const form = props.get('form')
    if (form) {
      validatePageForm(file, form, permissionNode.text, permissions)
    }
    const selection = props.get('selectionPermission')
    const selectionNode = selection && unwrapExpression(selection)
    if (
      selectionNode &&
      (!ts.isStringLiteral(selectionNode) || permissions.get(selectionNode.text) === undefined)
    ) {
      throw new RegistryValidationError([
        `${path}：pages.selectionPermission 须为已安装模块的权限字面量。`,
      ])
    }
    const searchExpr = props.get('search')
    const searchNode = searchExpr && unwrapExpression(searchExpr)
    const search: ('keyword' | 'status')[] = []
    if (searchNode) {
      if (!ts.isArrayLiteralExpression(searchNode)) {
        throw new RegistryValidationError([`${path}：pages.search 须为字符串字面量数组。`])
      }
      for (const el of searchNode.elements) {
        const s = unwrapExpression(el)
        if (!ts.isStringLiteral(s) || (s.text !== 'keyword' && s.text !== 'status')) {
          throw new RegistryValidationError([
            `${path}：pages.search 只支持 'keyword' 或 'status'。`,
          ])
        }
        search.push(s.text)
      }
    }
    return {
      pathname: pathnameNode.text,
      permission: permissionNode.text,
      selectionPermission: selectionNode?.text,
      search,
    }
  })
}

function generateAiNavigation(
  features: readonly Slice[],
  declarations: ReadonlyMap<string, ts.SourceFile>,
  permissions: PermissionKinds,
) {
  const byPath = new Map<string, ParsedAiPage & { domain: string }>()
  const crudPaths = new Set<string>()
  for (const feature of features) {
    if (!feature.files.has('ai.ts')) {
      continue
    }
    const filePath = `${registrySourcePaths.features}/${feature.relPath}/ai.ts`
    const file = declarations.get(filePath)
    if (!file) {
      continue
    }
    const crud = parseCrudPage(file, feature.key, permissions)
    if (crud) {
      crudPaths.add(feature.relPath)
    }
    for (const page of crud ? [crud] : parseAiPages(file, filePath, permissions)) {
      if (byPath.has(page.pathname)) {
        throw new RegistryValidationError([`${filePath}：AI 页面路径重复注册：${page.pathname}`])
      }
      byPath.set(page.pathname, { ...page, domain: feature.relPath })
    }
  }
  const pages = [...byPath.values()].sort((a, b) => compareAscii(a.pathname, b.pathname))
  const pathnames = pages.map((p) => JSON.stringify(p.pathname))
  const permissionEntries: [string, string][] = pages.map((p) => [
    p.pathname,
    JSON.stringify(p.permission),
  ])
  const selectionEntries = pages.flatMap<[string, string]>((page) =>
    page.selectionPermission ? [[page.pathname, JSON.stringify(page.selectionPermission)]] : [],
  )
  const keywordPaths = pages
    .filter((p) => p.search.includes('keyword'))
    .map((p) => JSON.stringify(p.pathname))
  const statusPaths = pages
    .filter((p) => p.search.includes('status'))
    .map((p) => JSON.stringify(p.pathname))
  const forms = pages.flatMap<[string, string]>((page) =>
    page.crudForm ? [[page.pathname, JSON.stringify(page.crudForm)]] : [],
  )
  const content = renderFile([
    `export const AI_CRUD_FORMS = ${genObjectFromRawEntries(forms)} as const`,
    `export const AI_PAGE_PATHNAMES = ${genArrayFromRaw(pathnames)} as const`,
    `export const AI_PAGE_PERMISSIONS = ${genObjectFromRawEntries(permissionEntries)} as const`,
    `export const AI_PAGE_SELECTION_PERMISSIONS: Readonly<Partial<Record<(typeof AI_PAGE_PATHNAMES)[number], string>>> = ${genObjectFromRawEntries(selectionEntries)}`,
    `export const AI_KEYWORD_SEARCH_PATHNAMES: ReadonlySet<(typeof AI_PAGE_PATHNAMES)[number]> = new Set(${genArrayFromRaw(keywordPaths)})`,
    `export const AI_STATUS_SEARCH_PATHNAMES: ReadonlySet<(typeof AI_PAGE_PATHNAMES)[number]> = new Set(${genArrayFromRaw(statusPaths)})`,
  ])
  return { content, crudPaths, pages }
}

function constantObject(file: ts.SourceFile, name: string) {
  const declarations = exportedConstants(file).filter(
    (d) => ts.isIdentifier(d.name) && d.name.text === name,
  )
  const value = declarations[0]?.initializer
  const object = value && unwrapExpression(value)
  if (declarations.length !== 1 || !object || !ts.isObjectLiteralExpression(object)) {
    throw new RegistryValidationError([`${file.fileName}：须以对象字面量导出 ${name}。`])
  }
  return object
}

function literalProperties(
  file: ts.SourceFile,
  object: ts.ObjectLiteralExpression,
  methods: readonly string[] = [],
) {
  const result = new Map<string, ts.Expression>()
  for (const p of object.properties) {
    if (
      !(
        ts.isPropertyAssignment(p) ||
        ts.isShorthandPropertyAssignment(p) ||
        (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name) && methods.includes(p.name.text))
      ) ||
      !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ||
      result.has(p.name.text)
    ) {
      throw new RegistryValidationError([`${file.fileName}：需要唯一且静态的属性名称。`])
    }
    result.set(p.name.text, ts.isPropertyAssignment(p) ? p.initializer : p.name)
  }
  return result
}

/** 读取清单里的字符串数组字段；未声明时返回空数组，非字面量数组直接报错。 */
function stringList(
  props: ReadonlyMap<string, ts.Expression>,
  key: string,
  path: string,
): readonly string[] | undefined {
  const value = props.get(key)
  const list = value && unwrapExpression(value)
  if (!list) {
    return undefined
  }
  if (!ts.isArrayLiteralExpression(list) || !list.elements.every(ts.isStringLiteral)) {
    throw new RegistryValidationError([`${path}：${key} 必须是字符串字面量数组。`])
  }
  return list.elements.flatMap((element) => (ts.isStringLiteral(element) ? [element.text] : []))
}

function parseRegistry(file: ts.SourceFile, path: string, value?: ts.Expression) {
  const object = value && unwrapExpression(value)
  if (object && !ts.isObjectLiteralExpression(object)) {
    throw new RegistryValidationError([`${path}：registry 须为对象字面量。`])
  }
  const props = object ? literalProperties(file, object) : new Map<string, ts.Expression>()
  const allowed = ['bindings', 'provider', 'adminFeature', 'schemaOnly', 'assetDirectories']
  for (const key of props.keys()) {
    if (
      !allowed.includes(key) ||
      (key !== 'bindings' && path.startsWith(registrySourcePaths.plugins + '/'))
    ) {
      throw new RegistryValidationError([`${path}：不支持 registry.${key}。`])
    }
  }
  const bindings = (stringList(props, 'bindings', path) ?? []).map((binding) => {
    const match = /^(admin|contract):([a-z][a-z0-9-]*)$/.exec(binding)
    if (!match) {
      throw new RegistryValidationError([
        `${path}：非法绑定 ${binding}，须为 admin:名称 或 contract:名称。`,
      ])
    }
    return (match[1] === 'admin' ? bindingRoots.admin : bindingRoots.contract) + '/' + match[2]
  })
  const assetDirectories = stringList(props, 'assetDirectories', path) ?? []
  if (
    new Set(assetDirectories).size !== assetDirectories.length ||
    assetDirectories.some((name) => !segmentPattern.test(name) || name === 'skills')
  ) {
    throw new RegistryValidationError([
      `${path}：assetDirectories 仅允许互不重复的一级资源目录，不能覆盖 skills。`,
    ])
  }
  const schemaOnly = literalBoolean(props.get('schemaOnly'))
  if (props.has('schemaOnly') && schemaOnly !== true) {
    throw new RegistryValidationError([`${path}：schemaOnly 只能声明为 true。`])
  }
  const provider = props.get('provider')
  if (provider && (!ts.isStringLiteral(provider) || !['ai', 'external'].includes(provider.text))) {
    throw new RegistryValidationError([`${path}：provider 只能声明为 ai 或 external。`])
  }
  const adminFeature = props.get('adminFeature')
  if (
    adminFeature &&
    (!ts.isStringLiteral(adminFeature) || !segmentPattern.test(adminFeature.text))
  ) {
    throw new RegistryValidationError([`${path}：adminFeature 必须是合法的目录名。`])
  }
  return {
    bindings,
    assetDirectories,
    schemaOnly,
    provider: provider?.text,
    adminFeature: adminFeature?.text,
  }
}

function parseManifest(file: ts.SourceFile, path: string, id: string) {
  const props = literalProperties(file, constantObject(file, 'moduleManifest'))
  const declaredId = props.get('id')
  if (
    !declaredId ||
    !ts.isStringLiteral(declaredId) ||
    declaredId.text !== id ||
    !segmentPattern.test(id)
  ) {
    throw new RegistryValidationError([`${path}：模块 id 必须与目录或插件名称「${id}」一致。`])
  }
  const deps = stringList(props, 'deps', path) ?? []
  if (
    new Set(deps).size !== deps.length ||
    deps.some((dep) => !segmentPattern.test(dep) || dep === id)
  ) {
    throw new RegistryValidationError([`${path}：deps 必须为互不重复的其他模块 id。`])
  }
  // `files` 是否存在即「该模块是否可裁剪」的判据；永久模块（如 mcp）不声明 `files`。
  const registry = parseRegistry(file, path, props.get('registry'))
  const files = stringList(props, 'files', path)
  const guardExempt = stringList(props, 'guardExempt', path) ?? []
  // 策略在核心查询装载前同步选择，生成独立入口可避免核心导入完整插件图。
  const contributionValue = props.get('contributes')
  const contributions = contributionValue && unwrapExpression(contributionValue)
  if (contributions && !ts.isObjectLiteralExpression(contributions)) {
    throw new RegistryValidationError([`${path}：contributes 须为对象字面量`])
  }
  const entries = contributions && literalProperties(file, contributions)
  const capabilities = entries ? [...entries.keys()] : []
  if (registry.schemaOnly) {
    const plugins = entries?.get('httpPlugins')
    const list = plugins && unwrapExpression(plugins)
    if (!list || !ts.isArrayLiteralExpression(list) || !list.elements.length) {
      throw new RegistryValidationError([`${path}：schemaOnly 需要声明非空的 httpPlugins 数组。`])
    }
  }
  return { path, id, capabilities, deps, files, guardExempt, registry }
}

type Manifest = ReturnType<typeof parseManifest>

function generateModules(active: readonly Manifest[], installedIds: ReadonlySet<string>) {
  const allocate = createAliasAllocator()
  const entries = active.map((m) => ({
    hasScopeStrategy: m.capabilities.includes('scopeStrategy'),
    alias: allocate(routeKey(m.id) + 'Module'),
    source: m.path.startsWith(registrySourcePaths.features + '/')
      ? '#features/' + m.path.slice(registrySourcePaths.features.length + 1, -3)
      : '../http/plugins/' + m.path.slice(registrySourcePaths.plugins.length + 1),
  }))
  const providers = entries.filter((e) => e.hasScopeStrategy)
  if (providers.length > 1) {
    throw new RegistryValidationError(['只能有一个模块注册 scopeStrategy'])
  }
  const provider = providers[0]
  const aliases = entries.map((e) => e.alias)
  return {
    mode: renderFile([`export const hasDepartmentScope: boolean = ${Boolean(provider)}`]),
    scope: renderFile(
      [
        renderImport('#shared/module-manifest', ['moduleScopeStrategy']),
        ...(provider ? [renderImport(provider.source, ['moduleManifest'])] : []),
      ],
      [`export const scopeStrategy = moduleScopeStrategy(${provider ? 'moduleManifest' : ''})`],
    ),
    content: renderFile(
      ["import { Layer } from 'effect'"],
      [
        ...entries
          .filter((e) => e.source.startsWith('#'))
          .map((e) => renderImport(e.source, [{ name: 'moduleManifest', as: e.alias }])),
        renderImport('#infra/env', ['type AppEnv']),
        renderImport('#shared/module-manifest', [
          'createModuleRegistry',
          ...(entries.length ? ['moduleLayers', 'moduleTasks'] : []),
        ]),
      ],
      entries
        .filter((e) => e.source.startsWith('.'))
        .map((e) => renderImport(e.source, [{ name: 'moduleManifest', as: e.alias }])),
      [
        `const installedModuleIds = ${stringArray([...installedIds].sort(compareAscii).map((id) => `'${id}'`))} as const`,
      ],
      [
        `const activeModules = ${stringArray(aliases)} as const`,
        'export const moduleRegistry = createModuleRegistry(activeModules, installedModuleIds)',
      ],
      [
        `export function buildModuleLayers(${entries.length ? 'env' : '_env'}: AppEnv) {`,
        ...(entries.length
          ? [
              '  return Layer.mergeAll(',
              '    Layer.empty,',
              ...aliases.map((a) => `    ...moduleLayers(${a}, env),`),
              '  )',
            ]
          : ['  return Layer.empty']),
        '}',
      ],
      [
        'export function createModuleTasks() {',
        `  return ${stringArray(
          aliases.map((a) => `...moduleTasks(${a})`),
          '  ',
        )}`,
        '}',
      ],
    ),
  }
}

function stringArray(items: string[], indent = '') {
  return items.length
    ? '[\n' + items.map((i) => indent + '  ' + i + ',').join('\n') + '\n' + indent + ']'
    : '[]'
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isMissing(error)) {
      return false
    }
    throw error
  }
}

const guardExemptMarker = '{{GUARD_EXEMPT_CLAUSE}}'
const guardExemptHeader = '-- 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。'

async function listDeliveryFiles(rootDir: string): Promise<readonly string[]> {
  const files: string[] = []
  async function visit(relative: string) {
    let entries: Dirent[]
    try {
      entries = await readdir(join(rootDir, relative), { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) {
        return
      }
      throw error
    }
    await Promise.all(
      entries.map(async (entry) => {
        const child = `${relative}/${entry.name}`
        if (isDeliveryDirectory(entry)) {
          await visit(child)
        } else if (entry.isFile()) {
          files.push(child)
        }
      }),
    )
  }
  await Promise.all(deliveryRoots.map((root) => visit(root)))
  return files.sort(compareAscii)
}

/**
 * 双向断言：声明的 glob 必须命中文件；命中命名空间约定的文件必须被声明；glob 不得跨模块重复。
 * 只对声明了 `files` 的模块生效，插件型永久模块（如 mcp）不参与交付裁剪。
 */
function validateModuleDeliverables(
  manifests: readonly ReturnType<typeof parseManifest>[],
  repoFiles: readonly string[],
  violations: string[],
) {
  const globOwners = new Map<string, string>()
  for (const manifest of manifests) {
    for (const glob of manifest.files ?? []) {
      const owner = globOwners.get(glob)
      if (owner !== undefined) {
        violations.push(`${manifest.path}：文件 glob 与模块「${owner}」重复：${glob}`)
      } else {
        globOwners.set(glob, manifest.id)
      }
      const error = deliveryGlobError(glob, (_, matches) => repoFiles.some(matches))
      if (error) {
        violations.push(`${manifest.path}：${error}`)
      }
    }
  }
  for (const manifest of manifests) {
    const candidates = repoFiles.filter((file) => file.includes(manifest.id))
    for (const convention of moduleNamespaceConventions) {
      const pattern = convention.replace('{id}', manifest.id)
      for (const file of candidates) {
        if (
          matchesGlob(file, pattern) &&
          !(manifest.files ?? []).some((glob) => matchesGlob(file, glob))
        ) {
          violations.push(`${manifest.path}：${file} 落在模块命名空间内但未在 files 中声明。`)
        }
      }
    }
  }
}

function renderModuleDeliverables(
  { manifests, deliverables, bindingSources }: Awaited<ReturnType<typeof prepareRegistries>>,
  externalQueries: ReturnType<typeof agentQueries>,
  sharedSkillFiles: readonly string[],
) {
  const entries = deliverables.toSorted((a, b) => compareAscii(a.id, b.id))
  return renderFile([
    'export const moduleDeliverables = {',
    ...entries.flatMap((manifest) => [
      // 模块 id 允许 kebab-case（`segmentPattern`），不引号化会写出无法解析的 `audit-hooks: {`。
      `  '${manifest.id}': {`,
      `    files: ${stringArray(
        manifest.files.map((glob) => `'${glob}'`),
        '    ',
      )},`,
      `    guardExempt: ${stringArray(
        manifest.guardExempt.map((table) => `'${table}'`),
        '    ',
      )},`,
      '  },',
    ]),
    '}',
    '',
    'export const moduleDependencies = {',
    ...[...manifests]
      .sort((a, b) => compareAscii(a.id, b.id))
      .map(({ id, deps }) => `  '${id}': ${stringArray(deps.map((dep) => `'${dep}'`))},`),
    '}',
    '',
    `export const bindingSources = ${JSON.stringify(bindingSources)}`,
    `export const externalQueryFiles = ${JSON.stringify([...new Set(externalQueries.map(({ file }) => file))])}`,
    `export const sharedSkillFiles = ${JSON.stringify(sharedSkillFiles)}`,
  ])
}

/** 根据模块清单展开更新时间触发器的豁免表。 */
function renderInitialGuards(template: string, exemptTables: readonly string[]): string {
  const clause = exemptTables.length
    ? `      AND table_name NOT IN (${[...new Set(exemptTables)]
        .sort(compareAscii)
        .map((table) => `'${table}'`)
        .join(', ')})`
    : ''
  return `${guardExemptHeader}\n${template.replace(guardExemptMarker, clause)}`
}

function generatePermissions(
  domains: readonly Slice[],
  sources: ReadonlyMap<string, ts.SourceFile>,
) {
  const entries = domains.filter((d) => d.files.has('permissions.ts'))
  const names = new Map<string, boolean | undefined>()
  for (const d of entries) {
    const file = sources.get(`${registrySourcePaths.domains}/${d.relPath}/permissions.ts`)!
    for (const [name, metadata] of literalProperties(file, constantObject(file, 'permissions'))) {
      if (names.has(name)) {
        throw new RegistryValidationError([`${file.fileName}：权限点重复注册：${name}`])
      }
      const action = unwrapExpression(metadata)
      names.set(
        name,
        ts.isObjectLiteralExpression(action)
          ? literalBoolean(literalProperties(file, action).get('mutating'))
          : undefined,
      )
    }
  }
  const content = renderFile(
    entries.length
      ? ['/* oxlint-disable no-restricted-imports -- 生成器按已安装域静态聚合权限。 */']
      : [],
    entries.map((d) =>
      renderImport(`./domains/${d.relPath}/permissions.ts`, [
        { name: 'permissions', as: d.key + 'Permissions' },
      ]),
    ),
    entries.length
      ? [
          'export const domainPermissions = {',
          ...entries.map((d) => `  ...${d.key}Permissions,`),
          '} as const',
        ]
      : ['export const domainPermissions = {} as const'],
  )
  return { content, names }
}

function generateComments(names: readonly string[], sources: ReadonlyMap<string, ts.SourceFile>) {
  const imports: string[] = []
  const spreads: string[] = []
  const allocate = createAliasAllocator()
  for (const name of names) {
    const path = `${registrySourcePaths.schema}/${name}`
    const declarations = exportedConstants(sources.get(path)!).filter(
      (d) => ts.isIdentifier(d.name) && d.name.text.endsWith('Comments'),
    )
    if (!declarations.length) {
      throw new RegistryValidationError([`${path}：须导出 *Comments 数组。`])
    }
    const symbols = declarations.map((d) => {
      const array = d.initializer && unwrapExpression(d.initializer)
      if (!ts.isIdentifier(d.name) || !array || !ts.isArrayLiteralExpression(array)) {
        throw new RegistryValidationError([`${path}：注释声明必须是数组。`])
      }
      const alias = allocate(d.name.text)
      spreads.push('...' + alias)
      return { name: d.name.text, as: alias }
    })
    imports.push(renderImport('./schema/' + name, symbols))
  }
  return renderFile(imports, [`export const commentDescriptors = ${stringArray(spreads)} as const`])
}

async function writeRegistry(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** 预校验待新增切片的目录布局与路由键是否与现有工作区冲突（供脚手架 `--dry-run` 与落盘前使用）。 */
export async function validatePlannedSlice(options: {
  readonly rootDir: string
  readonly name: string
  readonly group?: string
}): Promise<readonly string[]> {
  const { rootDir, name, group } = options
  const violations: string[] = []
  const plannedRelPath = group ? `${group}/${name}` : name
  const plannedKey = routeKey(name)

  if (!segmentPattern.test(name)) {
    violations.push(`切片目录名「${name}」必须匹配 /^[a-z][a-z0-9-]*$/。`)
  }
  if (group !== undefined && !segmentPattern.test(group)) {
    violations.push(`分组目录名「${group}」必须匹配 /^[a-z][a-z0-9-]*$/。`)
  }

  const [domains, features] = await withSourceReader(rootDir, async (read) => {
    const files = await read([registrySourcePaths.scopes], violations)
    const scopes = parseScopes(files.get(registrySourcePaths.scopes), violations)
    return scanTrees(rootDir, read, scopes, violations)
  })

  for (const [kind, slices] of [
    ['domains', domains],
    ['features', features],
  ] as const) {
    const base = registrySourcePaths[kind]
    for (const slice of slices) {
      if (slice.relPath === plannedRelPath) {
        continue
      }
      if (slice.key === plannedKey) {
        violations.push(`${base}：路由键「${plannedKey}」与现有切片 ${slice.relPath} 冲突。`)
      }
      if (group !== undefined && slice.relPath === group) {
        violations.push(
          `${base}/${group}：已是平铺切片目录，不能再作为分组目录放置子切片 ${plannedRelPath}（禁止文件与子目录混放）。`,
        )
      }
      if (group === undefined && slice.relPath.startsWith(`${name}/`)) {
        violations.push(
          `${base}/${name}：已是分组目录（含 ${slice.relPath}），不能再作为平铺切片（禁止文件与子目录混放）。`,
        )
      }
    }
  }

  return [...new Set(violations)].sort(compareAscii)
}

async function scanTrees(
  rootDir: string,
  read: ReadSources,
  scopes: string[],
  violations: string[],
) {
  const [domains, features] = await Promise.all([
    scanSlices(rootDir, 'domains', read, scopes, violations),
    scanSlices(rootDir, 'features', read, scopes, violations),
  ])
  const schemaOnly = new Set<string>()
  for (const feature of features) {
    if (!feature.manifest?.registry.schemaOnly) {
      continue
    }
    schemaOnly.add(feature.relPath)
    const domain = domains.find((d) => d.relPath === feature.relPath)
    if (
      !domain ||
      scopes.some((scope) => hasScope(domain, scope)) ||
      feature.files.has('router.ts')
    ) {
      violations.push(
        `${feature.manifest.path}：schemaOnly 需要同路径的契约、HTTP 插件且不能声明作用域或 router.ts。`,
      )
    }
  }
  for (const domain of domains) {
    if (
      scopes.length &&
      !schemaOnly.has(domain.relPath) &&
      !scopes.some((scope) => hasScope(domain, scope))
    ) {
      violations.push(
        `${registrySourcePaths.domains}/${domain.relPath}：至少需要一个作用域文件（${scopes.map((scope) => scope + '.ts').join('、')}）。`,
      )
    }
  }
  return [domains, features] as const
}

/** 缺省入口属于核心，交付时始终保留。声明随模块删除后仍可重新生成缺省导出。 */
async function scanBindings(
  rootDir: string,
  manifests: readonly Manifest[],
  active: ReadonlySet<string>,
  violations: string[],
) {
  const owners = new Map<string, string>()
  for (const manifest of manifests) {
    for (const path of manifest.registry.bindings) {
      if (owners.has(path)) {
        violations.push(`${manifest.path}：绑定 ${path} 与模块 ${owners.get(path)} 重复。`)
      }
      owners.set(path, manifest.id)
    }
  }
  const inputs = new Set<string>()
  const retired: string[] = []
  const directories = await Promise.all(
    Object.values(bindingRoots).map(async (root) => {
      const path = join(rootDir, root)
      const files = (await isDirectory(path)) ? await readdir(path, { withFileTypes: true }) : []
      return { root, files }
    }),
  )
  for (const { root, files } of directories) {
    for (const file of files) {
      const path = root + '/' + file.name
      if (/\.(?:absent|installed)\.ts$/.test(file.name)) {
        if (
          !file.isFile() ||
          !segmentPattern.test(file.name.replace(/\.(?:absent|installed)\.ts$/, ''))
        ) {
          violations.push(`${path}：绑定实现必须为合法名称的常规文件。`)
        }
        inputs.add(path)
      } else if (file.isFile() && isBindingOutput(path)) {
        retired.push(path)
      }
    }
  }
  for (const [path, owner] of owners) {
    if (!inputs.has(path + '.installed.ts')) {
      violations.push(`${owner}：缺少绑定实现 ${path}.installed.ts。`)
    }
  }
  const bindings = []
  for (const file of [...inputs].sort(compareAscii)) {
    if (file.endsWith('.installed.ts')) {
      if (!inputs.has(file.replace(/\.installed\.ts$/, '.absent.ts'))) {
        violations.push(`${file}：缺少对应的 .absent.ts。`)
      }
      continue
    }
    const path = file.slice(0, -'.absent.ts'.length)
    const owner = owners.get(path)
    bindings.push({ path, installed: owner !== undefined && active.has(owner) })
  }
  const outputs = new Set(bindings.map(({ path }) => path + '.gen.ts'))
  return { bindings, retired: retired.filter((path) => !outputs.has(path)).sort(compareAscii) }
}

function scanWorkspace(rootDir: string) {
  return withSourceReader(rootDir, (read) => scanDeclarations(rootDir, read))
}

async function scanDeclarations(rootDir: string, read: ReadSources) {
  const violations: string[] = []
  const { schema, plugins, scopes: scopePath } = registrySourcePaths
  const [schemaDir, pluginDir] = await Promise.all(
    [schema, plugins].map((path) => readDirectory(rootDir, path, violations)),
  )
  const schemaFiles = (schemaDir ?? [])
    .filter(
      (f) =>
        f.isFile() &&
        f.name.endsWith('.ts') &&
        !f.name.endsWith('.gen.ts') &&
        f.name !== 'index.ts',
    )
    .map((f) => f.name)
    .sort(compareAscii)
  const comments = schemaFiles.filter((name) => name.endsWith('.comments.ts'))
  const pluginModules = (pluginDir ?? [])
    .filter((f) => f.isFile() && f.name.endsWith('.module.ts'))
    .map((f) => `${plugins}/${f.name}`)
    .sort(compareAscii)
  const sources = await read(
    [scopePath, ...comments.map((name) => `${schema}/${name}`)],
    violations,
  )
  const scopes = parseScopes(sources.get(scopePath), violations)
  const [domains, features] = await scanTrees(rootDir, read, scopes, violations)

  // 单侧整域删除表示裁剪。两侧同名仍须位于相同分组，并提供完整路由实现。
  const featuresByPath = new Map(features.map((f) => [f.relPath, f]))
  const featureKeys = new Set(features.map((f) => f.key))
  const domainKeys = new Set(domains.map((d) => d.key))
  const domainsByPath = new Set(domains.map((d) => d.relPath))
  for (const { relPath, key } of domains) {
    if (featuresByPath.get(relPath)?.manifest?.registry.schemaOnly) {
      continue
    }
    if (featureKeys.has(key) && !featuresByPath.get(relPath)?.files.has('router.ts')) {
      violations.push(
        `${registrySourcePaths.features}/${relPath}/router.ts：缺少契约对应的路由文件。`,
      )
    }
  }
  for (const { relPath, key, files } of features) {
    if (files.has('router.ts') && domainKeys.has(key) && !domainsByPath.has(relPath)) {
      violations.push(
        `${registrySourcePaths.features}/${relPath}/router.ts：缺少对应的契约目录 ${registrySourcePaths.domains}/${relPath}。`,
      )
    }
  }
  const installedFeatures = features.filter(
    (f) => !f.files.has('router.ts') || domainsByPath.has(f.relPath),
  )
  if (violations.length > 0) {
    throw new RegistryValidationError(violations.sort(compareAscii))
  }

  const permissionFiles = domains
    .filter((d) => d.files.has('permissions.ts'))
    .map((d) => `${registrySourcePaths.domains}/${d.relPath}/permissions.ts`)
  const aiFiles = installedFeatures.flatMap((f) =>
    ['ai.ts', 'agent.ts']
      .filter((name) => f.files.has(name))
      .map((name) => `${registrySourcePaths.features}/${f.relPath}/${name}`),
  )
  const filesToParse = [...permissionFiles, ...pluginModules, ...aiFiles]
  const declarations = filesToParse.length
    ? await read(filesToParse, violations)
    : new Map<string, ts.SourceFile>()
  if (violations.length > 0) {
    throw new RegistryValidationError(violations.sort(compareAscii))
  }
  const manifests = [
    ...installedFeatures.flatMap((f) => (f.manifest ? [f.manifest] : [])),
    ...pluginModules.map((path) =>
      parseManifest(
        declarations.get(path)!,
        path,
        path.slice(plugins.length + 1, -'.module.ts'.length),
      ),
    ),
  ]
  const installed = new Set([
    ...installedFeatures.map((f) => f.relPath.split('/').at(-1)!),
    ...manifests.map((m) => m.id),
  ])
  let active: Manifest[]
  try {
    active = resolveActiveModules(manifests, installed)
  } catch (error) {
    throw new RegistryValidationError([error instanceof Error ? error.message : String(error)])
  }
  const ids = new Set(active.map((m) => m.id))
  const activeFeatures = installedFeatures.filter((f) => !f.manifest || ids.has(f.manifest.id))
  const activePaths = new Set(activeFeatures.map((f) => f.relPath))
  const activeDomains = domains.filter((d) => activePaths.has(d.relPath))
  for (const provider of ['ai', 'external']) {
    if (active.filter((m) => m.registry.provider === provider).length > 1) {
      violations.push(`只能有一个模块提供 ${provider} 注册表。`)
    }
  }
  const { bindings, retired } = await scanBindings(rootDir, manifests, ids, violations)
  if (violations.length) {
    throw new RegistryValidationError(violations.sort(compareAscii))
  }
  return {
    installed,
    active,
    activeFeatures,
    activeDomains,
    ids,
    bindings,
    retired,
    violations,
    schemaFiles,
    comments,
    sources,
    scopes,
    declarations,
    manifests,
  }
}

/** 直接复用注册表扫描和 TS 字面量解析，不加载业务代码或读取本机环境。 */
export async function readDomainIndex(rootDir: string) {
  const workspace = await scanWorkspace(rootDir)
  const permissions = generatePermissions(workspace.activeDomains, workspace.declarations)
  return domainIndex(workspace, permissions.names, await listDeliveryFiles(rootDir))
}

function domainIndex(
  {
    activeFeatures,
    activeDomains: domains,
    declarations,
  }: Awaited<ReturnType<typeof scanWorkspace>>,
  actions: PermissionKinds,
  files: readonly string[],
) {
  const toolNames = new Set(['readBusinessSkill'])
  return activeFeatures.map((feature) => {
    const { relPath, key } = feature
    const id = relPath.split('/').at(-1)!
    const manifest = feature.manifest
    const contract = domains.some((domain) => domain.relPath === relPath)
      ? registrySourcePaths.domains + '/' + relPath
      : null
    const backend = registrySourcePaths.features + '/' + relPath
    const source = declarations.get(contract + '/permissions.ts')
    const permissions = source
      ? [...literalProperties(source, constantObject(source, 'permissions')).keys()]
      : []
    // 允许显式复用其他切片页面。分组切片默认使用完整路径。
    const adminPath = manifest?.registry.adminFeature ?? relPath
    const featureRoots = ['apps/admin/src/features/', 'apps/admin/src/features/system/'].map(
      (prefix) => prefix + adminPath,
    )
    // frontend 只供浏览目录。选测保留原始匹配范围，删除文件后仍能按声明找到消费者。
    const selectionGlobs = [
      ...new Set([
        ...featureRoots.map((root) => root + '/**'),
        'apps/admin/src/routes/**/' + adminPath + '.tsx',
        ...(manifest?.files ?? []).filter((pattern) => pattern.startsWith('apps/admin/src/')),
      ]),
    ]
    const adminFiles = files.filter(
      (file) =>
        file.startsWith('apps/admin/src/') &&
        (featureRoots.some((root) => file.startsWith(root + '/')) ||
          (file.includes('/routes/') && file.endsWith('/' + adminPath + '.tsx')) ||
          manifest?.files?.some((pattern) => matchesGlob(file, pattern))),
    )
    const frontend = [
      ...new Set(
        adminFiles
          .filter((path) => path.includes('/features/'))
          .map(
            (path) =>
              featureRoots.find((root) => path.startsWith(root + '/')) ??
              path
                .split('/')
                .slice(0, path.startsWith('apps/admin/src/features/system/') ? 6 : 5)
                .join('/'),
          ),
      ),
    ]
    const tests = files.filter(
      (path) =>
        (path.startsWith(backend + '/') ||
          (contract && path.startsWith(contract + '/')) ||
          adminFiles.includes(path)) &&
        /\.test\.tsx?$/.test(path),
    )
    return {
      id,
      key,
      domain: relPath,
      contract,
      backend,
      frontend,
      selectionGlobs,
      permissions,
      dependencies: manifest?.deps ?? [],
      agentQueries: featureQueries(feature, declarations, actions, toolNames),
      businessSkills: (feature.skills ?? []).map(({ name, requiredTools, external }) => ({
        name,
        requiredTools,
        external: manifest?.registry.provider === 'external' || external,
      })),
      optional: !!manifest?.files,
      routes: adminFiles.filter((path) => path.includes('/routes/')),
      tests,
      files: [...feature.files].filter((name) => !name.endsWith('.test.ts')).sort(compareAscii),
    }
  })
}

async function prepareRegistries(rootDir: string) {
  const workspace = await scanWorkspace(rootDir)
  const { manifests, violations, active, activeFeatures, activeDomains, declarations } = workspace
  // 绑定与声明它的清单一起交付，包括由其他可选模块携带的子切片。
  const bindingSources = manifests.flatMap((manifest) =>
    manifest.registry.bindings.map((path) => [path + '.installed.ts', manifest.path] as const),
  )
  const deliverables = manifests.flatMap((manifest) => {
    const files = manifest.files
    if (!files) {
      return []
    }
    for (const { path } of workspace.bindings) {
      if (files.some((glob) => matchesGlob(path + '.absent.ts', glob))) {
        violations.push(`${manifest.path}：缺省绑定 ${path}.absent.ts 必须随核心交付。`)
      }
    }
    const implementations = bindingSources.flatMap(([file, source]) =>
      source === manifest.path || files.some((glob) => matchesGlob(source, glob)) ? [file] : [],
    )
    return [{ ...manifest, files: [...files, ...implementations] }]
  })
  const repoFiles = deliverables.length ? await listDeliveryFiles(rootDir) : undefined
  if (repoFiles) {
    validateModuleDeliverables(deliverables, repoFiles, violations)
  }
  const permissions = generatePermissions(activeDomains, declarations)
  const navigation = active.some((m) => m.registry.provider === 'ai')
    ? generateAiNavigation(activeFeatures, declarations, permissions.names)
    : undefined
  return { ...workspace, deliverables, bindingSources, repoFiles, permissions, navigation }
}

/** 开发工具与生成器共用一次扫描。先只读检查同一份快照，再由调用方决定是否加载契约。 */
export async function readApplicationIndex(rootDir: string) {
  const workspace = await prepareRegistries(rootDir)
  const { driftedFiles } = await runSyncRegistries({ rootDir, check: true }, workspace)
  const { active, permissions, navigation, repoFiles } = workspace
  return {
    driftedFiles,
    domains: domainIndex(
      workspace,
      permissions.names,
      repoFiles ?? (await listDeliveryFiles(rootDir)),
    ),
    modules: active.map(({ id, path, deps, files, registry, capabilities }) => ({
      id,
      path,
      dependencies: deps,
      optional: files !== undefined,
      capabilities,
      registry,
    })),
    pages: navigation?.pages ?? [],
    permissions: [...permissions.names].map(([key, mutating]) => ({
      key,
      mutating: mutating ?? null,
    })),
  }
}

async function runSyncRegistries(
  options: {
    readonly rootDir: string
    readonly check?: boolean
  },
  prepared?: Awaited<ReturnType<typeof prepareRegistries>>,
): Promise<RegistryCheckResult | RegistryWriteResult> {
  const { rootDir, check } = options
  const workspace = prepared ?? (await prepareRegistries(rootDir))
  const {
    violations,
    schemaFiles,
    comments,
    sources,
    scopes,
    installed,
    active,
    activeFeatures,
    activeDomains,
    ids,
    bindings,
    retired: retiredBindings,
    declarations,
    permissions,
    navigation,
    manifests,
  } = workspace
  const isTemplate = await isDirectory(join(rootDir, 'scripts/template'))
  const templateOutputs: RegistryFile[] = []
  if (isTemplate || (await isDirectory(join(rootDir, 'libs/db/src/sql')))) {
    const guardTemplate = await readText(join(rootDir, templateSourcePaths.guards))
    if (guardTemplate === undefined) {
      violations.push(`${templateSourcePaths.guards}：缺少守卫脚本模板。`)
    } else if (!guardTemplate.includes(guardExemptMarker)) {
      violations.push(`${templateSourcePaths.guards}：缺少 ${guardExemptMarker} 占位符。`)
    } else {
      templateOutputs.push({
        path: templateOutputPaths.guards,
        content: renderInitialGuards(
          guardTemplate,
          manifests.flatMap((manifest) => manifest.guardExempt),
        ),
      })
    }
  }
  if (violations.length > 0) {
    throw new RegistryValidationError(violations.sort(compareAscii))
  }
  const modules = generateModules(active, installed)
  const external = activeFeatures.find((f) => f.manifest?.registry.provider === 'external')
  const queries = agentQueries(activeFeatures, declarations, permissions.names)
  const externalQueries = queries.filter(
    ({ external, externalAdapter }) => external && (!externalAdapter || ids.has(externalAdapter)),
  )
  const published = new Set(externalQueries.map(({ name }) => name))
  const sharedSkills = activeFeatures.flatMap(({ relPath, skills }) =>
    relPath === external?.relPath
      ? []
      : (skills ?? [])
          .filter(
            (skill) => skill.external && skill.requiredTools.every((name) => published.has(name)),
          )
          .map((skill) => ({
            file: `${registrySourcePaths.features}/${relPath}/skills/${skill.name}/SKILL.md`,
            skill,
          })),
  )
  if (isTemplate) {
    templateOutputs.unshift({
      path: templateOutputPaths.modules,
      content: renderModuleDeliverables(
        workspace,
        externalQueries,
        sharedSkills.map(({ file }) => file),
      ),
    })
  }
  const contributions = activeFeatures.filter((f) => f.files.has('external.ts'))
  const registries: RegistryFile[] = [
    { path: registryOutputPaths[0], content: generateDomains(scopes, activeDomains) },
    { path: registryOutputPaths[1], content: generateRouters(scopes, activeDomains) },
    { path: registryOutputPaths[2], content: generateTasks(activeFeatures) },
    ...(external
      ? [
          {
            path: externalOutput,
            content: renderFile(
              [
                ...queryImports(externalQueries),
                ...contributions.map(({ relPath }, i) =>
                  renderImport(`#features/${relPath}/external`, [
                    { name: 'registerExternal', as: `register${i}` },
                  ]),
                ),
              ],
              [
                `export const externalQueries = [${externalQueries.map(({ alias }) => alias).join(', ')}] as const`,
                `export const externalRegistrars = [${contributions.map((_, i) => `register${i}`).join(', ')}] as const`,
                `export const externalSkills = ${JSON.stringify(skillDefinitions([...(external.skills ?? []), ...sharedSkills.map(({ skill }) => skill)]))} as const`,
              ],
            ),
          },
        ]
      : []),
    ...(navigation
      ? [
          {
            path: registryOutputPaths[3],
            content: generateAiCapabilities(activeFeatures, queries, navigation.crudPaths),
          },
          {
            path: aiNavigationOutput,
            content: navigation.content,
          },
        ]
      : []),
    {
      path: registryOutputPaths[4],
      content: renderFile(
        schemaFiles
          .filter((name) => !name.endsWith('.comments.ts'))
          .map((name) => `export * from './${name}'`),
      ),
    },
    { path: registryOutputPaths[5], content: generateComments(comments, sources) },
    { path: registryOutputPaths[6], content: permissions.content },
    { path: registryOutputPaths[7], content: modules.content },
    { path: registryOutputPaths[8], content: modules.scope },
    { path: registryOutputPaths[9], content: modules.mode },
    {
      path: registryOutputPaths[12],
      content: renderFile(
        [
          ...(ids.has('csv') ? [renderImport('#infra/csv-adapter', ['csv'])] : []),
          ...(ids.has('excelize') ? [renderImport('#infra/workbook-adapter', ['xlsx'])] : []),
          renderImport('#infra/table-components', ['type TableComponents']),
        ],
        [
          `export const tableComponents: TableComponents = { ${[ids.has('csv') && 'csv', ids.has('excelize') && 'xlsx'].filter(Boolean).join(', ')} }`,
        ],
      ),
    },
    ...bindings.map(({ path, installed }) => ({
      path: `${path}.gen.ts`,
      content: renderFile([
        `export * from './${path.split('/').at(-1)}.${installed ? 'installed' : 'absent'}.ts'`,
      ]),
    })),
    ...templateOutputs,
  ]
  const generated = await Promise.all(
    registries.map(async (entry, index) => {
      if (index < 3 || entry.path.endsWith('.sql')) {
        return entry
      }
      const output = await format(
        entry.path,
        entry.content,
        formatConfig as Parameters<typeof format>[2],
      )
      if (output.errors.length) {
        throw new RegistryValidationError(output.errors.map((e) => `${entry.path}：${e.message}`))
      }
      return { path: entry.path, content: output.code }
    }),
  )
  const files = generated.map(({ path }) => path)
  const retired = [
    ...(navigation ? [] : [registryOutputPaths[3], aiNavigationOutput]),
    ...(external ? [] : [externalOutput]),
    ...retiredBindings,
  ]
  const oldFiles = await Promise.all(retired.map((path) => readText(join(rootDir, path))))
  const obsolete = retired.filter((_, i) => oldFiles[i]?.startsWith(header))
  const current = await Promise.all(files.map((path) => readText(join(rootDir, path))))
  const changed = generated.filter(
    ({ content }, index) =>
      current[index] === undefined || normalizeEol(current[index]) !== content,
  )
  if (check) {
    return {
      ok: changed.length === 0 && obsolete.length === 0,
      driftedFiles: [...changed.map(({ path }) => path), ...obsolete],
      files,
    }
  }

  await Promise.all(changed.map(({ path, content }) => writeRegistry(join(rootDir, path), content)))
  await Promise.all(obsolete.map((path) => rm(join(rootDir, path), { force: true })))
  return {
    ok: true,
    changedFiles: [...changed.map(({ path }) => path), ...obsolete],
    driftedFiles: [],
    files,
  }
}

/** 校验切片布局并同步契约、路由、任务和 AI 能力注册表（同工作区串行化，防止旧扫描覆盖新结果）。 */
export function syncRegistries(options: {
  readonly rootDir: string
  readonly check?: false
}): Promise<RegistryWriteResult>
export function syncRegistries(options: {
  readonly rootDir: string
  readonly check?: boolean
}): Promise<RegistryCheckResult | RegistryWriteResult>
export function syncRegistries(options: {
  readonly rootDir: string
  readonly check?: boolean
}): Promise<RegistryCheckResult | RegistryWriteResult> {
  return serializeByWorkspace(options.rootDir, () => runSyncRegistries(options))
}
