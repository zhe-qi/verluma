import { randomUUID } from 'node:crypto'
import { type Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  genArrayFromRaw,
  genExport,
  genImport,
  genObjectFromRawEntries,
  type ESMImport,
} from 'knitwork'

export const registrySourcePaths = {
  scopes: 'libs/contract/src/scopes.ts',
  domains: 'libs/contract/src/domains',
  features: 'apps/api/src/features',
} as const

export const registryOutputPaths = [
  'libs/contract/src/domains.gen.ts',
  'apps/api/src/composition/routers.gen.ts',
  'apps/api/src/composition/tasks.gen.ts',
  'apps/api/src/composition/ai-capabilities.gen.ts',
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
  'ai.ts',
  'README.md',
]

const workspaceLocks = new Map<string, Promise<unknown>>()

interface Slice {
  readonly relPath: string
  readonly key: string
  readonly files: ReadonlySet<string>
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

/** 只读取作用域对象的顶层属性，校验属性间逗号分隔与声明名唯一性。 */
function parseScopes(source: string, violations: string[]): string[] {
  const path = registrySourcePaths.scopes
  const tokens =
    source
      .match(
        /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[$\u200c\u200d\p{ID_Continue}]+|\S/gu,
      )
      ?.filter((token) => !token.startsWith('//') && !token.startsWith('/*')) ?? []
  const start = tokens.findIndex(
    (token, index) =>
      token === 'SCOPE_DEFINITIONS' &&
      tokens[index - 1] === 'const' &&
      tokens[index + 1] === '=' &&
      tokens[index + 2] === '{',
  )
  const closingDelimiters = new Map([
    ['{', '}'],
    ['[', ']'],
    ['(', ')'],
  ])
  const scopes = new Set<string>()
  const typeNames = new Map<string, string>()
  const stack = ['}']
  let angleDepth = 0
  let entry: string[] = []
  let sawValueEnd = false
  let syntaxError = false

  function flushEntry(isComma: boolean) {
    if (entry.length === 0 && !isComma) {
      return
    }
    const [rawName = '', colon, value] = entry
    const name = rawName.startsWith("'") || rawName.startsWith('"') ? rawName.slice(1, -1) : rawName
    if (
      colon !== ':' ||
      value === undefined ||
      !identifierPattern.test(name) ||
      name === '__proto__'
    ) {
      const key = entry.slice(0, Math.max(1, entry.indexOf(':'))).join('')
      violations.push(`${path}：作用域名称必须是有效的标识符，收到「${key}」。`)
      return
    }
    if (scopes.has(name)) {
      violations.push(`${path}：重复声明作用域「${name}」。`)
      return
    }
    const typeName = `${pascalCase(name)}Contract`
    const existingType = typeNames.get(typeName)
    if (existingType !== undefined) {
      violations.push(
        `${path}：作用域「${name}」与「${existingType}」首字母大写后导出类型名「${typeName}」冲突。`,
      )
      return
    }
    scopes.add(name)
    typeNames.set(typeName, name)
  }

  for (let index = start === -1 ? tokens.length : start + 3; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) {
      break
    }
    if (stack.length === 1 && angleDepth === 0 && (token === ',' || token === '}')) {
      flushEntry(token === ',')
      if (token === '}') {
        if (tokens[index + 1] === 'as' && tokens[index + 2] === 'const') {
          if (scopes.size === 0) {
            violations.push(`${path}：SCOPE_DEFINITIONS 至少需要声明一个作用域。`)
          }
          return [...scopes]
        }
        break
      }
      entry = []
      sawValueEnd = false
      continue
    }
    if (stack.length === 1) {
      if (sawValueEnd && token !== 'as' && token !== 'satisfies' && token !== '.') {
        violations.push(
          `${path}：SCOPE_DEFINITIONS 顶层属性之间缺少逗号分隔（在「${token}」之前）。`,
        )
        syntaxError = true
        break
      }
      if (token === '<') {
        angleDepth += 1
      } else if (token === '>' && angleDepth > 0) {
        angleDepth -= 1
      } else if (angleDepth === 0) {
        entry.push(token)
      }
    }
    const closing = closingDelimiters.get(token)
    if (closing !== undefined) {
      stack.push(closing)
    } else if (token === '}' || token === ']' || token === ')') {
      if (stack.pop() !== token) {
        syntaxError = true
        break
      }
      if (stack.length === 1 && entry.length >= 3 && entry[1] === ':') {
        sawValueEnd = true
      }
    }
  }

  if (!syntaxError) {
    violations.push(`${path}：应声明 SCOPE_DEFINITIONS = { ... } as const。`)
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

async function scanSlices(
  rootDir: string,
  kind: 'domains' | 'features',
  scopes: readonly string[],
  violations: string[],
): Promise<Slice[]> {
  const sourcePath = registrySourcePaths[kind]
  const isDomain = kind === 'domains'
  const scopeFiles = scopes.map((scope) => `${scope}.ts`)
  const allowed = isDomain ? ['schema.ts', ...scopeFiles] : featureFiles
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
    const dirs = entries.filter((entry) => entry.isDirectory())
    const files = entries.filter((entry) => !entry.isDirectory())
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
      if (scopeFiles.length > 0 && !scopeFiles.some((file) => fileNames.has(file))) {
        violations.push(`${path}：至少需要一个作用域文件（${scopeFiles.join('、')}）。`)
      }
    }
    return [{ relPath, key: routeKey(name), files: fileNames }]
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
      return [
        `export const ${name} = ${renderObject(entries)}`,
        `export type ${pascalCase(name)} = typeof ${name}`,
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
    'AnyRouter',
    'AppRouterContext',
    'ContractScope',
    'createAppRouters',
    ...scopes.flatMap((scope) => [`${scope}Contract`, `${scope}Impl`]),
  ])
  const allocate = createAliasAllocator(reserved)
  const aliases = new Map<string, string>()

  const imports = domains.map((domain) =>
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
    [renderImport('@orpc/server', ['implement', 'type AnyRouter'])],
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
      `  return ${renderObject(entries, '  ')} satisfies Record<ContractScope, AnyRouter>`,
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

function generateAiCapabilities(features: readonly Slice[]): string {
  const capabilities = features.filter((feature) => feature.files.has('ai.ts'))
  const allocate = createAliasAllocator(new Set(['createFeatureAiCapabilities']))
  const entries = capabilities.map(({ key, relPath }) => ({
    relPath,
    alias: allocate(`create_${key}_aiCapabilities`),
  }))
  const calls = entries.map(({ alias }) => `${alias}()`)
  const inlineReturn = `  return [${calls.join(', ')}] as const`
  const returnLine =
    inlineReturn.length <= 100
      ? inlineReturn
      : `  return ${genArrayFromRaw(calls, '  ').replace(/(\n *\])$/, ',$1')} as const`
  return renderFile(
    entries.map(({ alias, relPath }) =>
      renderImport(`#features/${relPath}/ai`, [{ name: 'createAiCapabilities', as: alias }]),
    ),
    ['export function createFeatureAiCapabilities() {', returnLine, '}'],
  )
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

  const source = await readText(join(rootDir, registrySourcePaths.scopes))
  const scopes = source === undefined ? [] : parseScopes(source, violations)
  const [domains, features] = await Promise.all([
    scanSlices(rootDir, 'domains', scopes, violations),
    scanSlices(rootDir, 'features', scopes, violations),
  ])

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

async function runSyncRegistries(options: {
  readonly rootDir: string
  readonly check?: boolean
}): Promise<RegistryCheckResult | RegistryWriteResult> {
  const { rootDir, check } = options
  const violations: string[] = []
  const source = await readText(join(rootDir, registrySourcePaths.scopes))
  if (source === undefined) {
    violations.push(`${registrySourcePaths.scopes}：文件不存在。`)
  }
  const scopes = source === undefined ? [] : parseScopes(source, violations)
  const [domains, features] = await Promise.all([
    scanSlices(rootDir, 'domains', scopes, violations),
    scanSlices(rootDir, 'features', scopes, violations),
  ])

  const routerPaths = new Set(
    features.filter((feature) => feature.files.has('router.ts')).map((feature) => feature.relPath),
  )
  for (const { relPath } of domains) {
    if (!routerPaths.delete(relPath)) {
      violations.push(
        `${registrySourcePaths.features}/${relPath}/router.ts：缺少契约对应的路由文件。`,
      )
    }
  }
  for (const relPath of routerPaths) {
    violations.push(
      `${registrySourcePaths.features}/${relPath}/router.ts：缺少对应的契约目录 ${registrySourcePaths.domains}/${relPath}。`,
    )
  }
  if (violations.length > 0) {
    throw new RegistryValidationError(violations.sort(compareAscii))
  }

  const generated: RegistryFile[] = [
    { path: registryOutputPaths[0], content: generateDomains(scopes, domains) },
    { path: registryOutputPaths[1], content: generateRouters(scopes, domains) },
    { path: registryOutputPaths[2], content: generateTasks(features) },
    { path: registryOutputPaths[3], content: generateAiCapabilities(features) },
  ]
  const files = generated.map(({ path }) => path)
  const current = await Promise.all(files.map((path) => readText(join(rootDir, path))))
  const changed = generated.filter(
    ({ content }, index) =>
      current[index] === undefined || normalizeEol(current[index]) !== content,
  )
  if (check) {
    return { ok: changed.length === 0, driftedFiles: changed.map(({ path }) => path), files }
  }

  await Promise.all(changed.map(({ path, content }) => writeRegistry(join(rootDir, path), content)))
  return { ok: true, changedFiles: changed.map(({ path }) => path), driftedFiles: [], files }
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
