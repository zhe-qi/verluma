import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { posix, resolve } from 'node:path'
import process from 'node:process'

import * as ts from 'typescript/ast'

import { syncRegistries, type readDomainIndex } from '@verluma/registry-plugin'
import { unwrapExpression } from '@verluma/registry-plugin/ast'

import {
  exportedConstants,
  withSourceReader,
  type ReadSources,
} from '../../libs/registry-plugin/src/source.ts'
import { errorMessage } from '../effect-script.ts'
import { type Transitions } from './state-transitions.ts'

type Domain = Awaited<ReturnType<typeof readDomainIndex>>[number]
type Locations = (
  name: 'references' | 'definition',
  file: string,
  call: ts.Identifier,
) => Promise<{ file: string; line: number; column: number }[]>

function operationProperty(source: ts.SourceFile, variable: string, name: string) {
  const value = exportedConstants(source).find((d) => d.name.getText() === variable)?.initializer
  if (!value) {
    return
  }
  const init = unwrapExpression(value)
  const object = ts.isCallExpression(init) ? init.arguments.at(0) : init
  if (object && ts.isObjectLiteralExpression(object)) {
    return object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name)
  }
}

// 仅从当前作用域该路由的处理器找服务调用。函数名与操作名没有固定换算规则。
function serviceCall(handler: ts.Node) {
  const names = new Set<string>()
  for (const statement of handler.getSourceFile().statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/[/.]service(?:\.ts)?$/.test(statement.moduleSpecifier.text)
    ) {
      continue
    }
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      bindings.elements.forEach((item) => names.add(item.name.text))
    }
  }
  const calls = new Map<string, ts.Identifier>()
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.has(node.expression.text)
    ) {
      calls.set(node.expression.text, node.expression)
    }
    node.forEachChild(visit)
  }
  visit(handler)
  return calls.size === 1 ? [...calls.values()][0] : undefined
}

async function withLocations<T>(use: (locations: Locations) => Promise<T>) {
  const require = createRequire(import.meta.url)
  const serverRequire = createRequire(require.resolve('@0xdeafcafe/tslsp-mcp/package.json'))
  const { Client } = serverRequire('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = serverRequire('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'verluma-context', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['scripts/mcp/ts-lsp-mcp.mjs'],
        cwd: process.cwd(),
      }),
    )
    return await use(async (name, file, call) => {
      const position = call.getSourceFile().getLineAndCharacterOfPosition(call.getStart())
      const result: { isError?: boolean; content: { text?: string }[] } = await client.callTool({
        name,
        arguments: { file, ...position, limit: name === 'references' ? 500 : undefined },
      })
      if (result.isError) {
        throw new Error('TypeScript MCP 查询失败：' + name)
      }
      // 当前 MCP 按项目根输出一基位置和源码摘要。截断、未知格式或越界路径都不能当成无调用。
      return result.content
        .map((item) => item.text)
        .join('\n')
        .split('\n')
        .map((row) => {
          const match = /^((?:apps|libs)\/[\w./-]+\.tsx?):(\d+):(\d+)(?:  |$)/.exec(
            row.replaceAll('\\', '/'),
          )
          if (!match || match[1]!.includes('../')) {
            throw new Error('TypeScript MCP 位置不完整：' + name)
          }
          return { file: match[1]!, line: Number(match[2]), column: Number(match[3]) }
        })
    })
  } finally {
    await client.close()
  }
}

async function traceService(
  read: ReadSources,
  router: string,
  call: ts.Identifier,
  locations: Locations,
  transitions?: Transitions,
) {
  const refs = await locations('references', router, call)
  const problems: string[] = []
  const sources = await read([...new Set(refs.map((ref) => ref.file))], problems)
  if (problems.length) {
    throw new Error(problems.join('\n'))
  }
  let entry
  const direct = new Map<string, Set<number>>()
  for (const { file, line, column } of refs) {
    const source = sources.get(file)!
    const token = ts.getTokenAtPosition(
      source,
      source.getPositionOfLineAndCharacter(line - 1, column - 1),
    )
    const parent = token.parent
    if (
      (ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent)) &&
      parent.name === token &&
      /[/.]service\.ts$/.test(file)
    ) {
      entry = { service: { file, line, symbol: token.getText() }, declaration: parent }
    }
    // 引用中也有导入、类型和回调。只保留直接作为调用目标的标识符。
    const callee = ts.isPropertyAccessExpression(parent) && parent.name === token ? parent : token
    if (ts.isCallExpression(callee.parent) && callee.parent.expression === callee) {
      direct.getOrInsertComputed(file, () => new Set()).add(line)
    }
  }
  if (!entry) {
    throw new Error('未确认服务声明')
  }
  const { service, declaration } = entry
  const directCalls = [...direct.keys()].sort().map((file) => ({
    file,
    lines: [...direct.get(file)!].sort((a, b) => a - b),
  }))
  const trace = {
    service,
    directCalls,
    verifyPlan: 'pnpm run verify --plan --json ' + service.file,
  }
  const hints = await serviceHints(service.file, declaration, locations).catch(
    (error: unknown) => ({
      reason: errorMessage(error),
    }),
  )
  if ('reason' in hints) {
    return { ...trace, status: 'partial', reason: hints.reason }
  }
  const evidence = { ...trace, sourceHints: hints.sourceHints }
  if (!transitions) {
    return { ...evidence, status: 'resolved' }
  }
  if (transitions.status === 'partial') {
    return { ...evidence, status: 'partial', reason: transitions.reason }
  }
  // 仓储名只用于筛选；同名局部函数或跨域调用不能证明该操作会写入本领域。
  try {
    const calls = hints.repoCalls.flatMap((target) => {
      const write = transitions.writes.find((w) => w.repo.symbol === target.text)
      return write ? [{ target, write }] : []
    })
    const transitionHints = await Promise.all(
      calls.map(async ({ target, write }) => {
        const defs = await locations('definition', service.file, target)
        const def = defs.at(0)
        const { repo } = write
        if (
          defs.length !== 1 ||
          def?.file !== repo.file ||
          def.line !== repo.line ||
          def.column !== repo.column
        ) {
          throw new Error('无法确认状态写入声明 ' + target.text)
        }
        return { ...write, call: { file: service.file, line: lineOf(target) } }
      }),
    )
    return { ...evidence, status: 'resolved', transitionHints }
  } catch (error) {
    return { ...evidence, status: 'partial', reason: errorMessage(error) }
  }
}

// 管理台有独立 TS 工程。文本命中也可能是缓存键或测试桩，不能并入服务调用。
function frontendHints(scope: string, route: string, rpcPath: string) {
  const client = scope === 'admin' ? 'orpc' : scope === 'public' ? 'orpcPublic' : null
  const text = client ? '\\b' + client + '(?:Client)?\\.' + RegExp.escape(route) + '|' : ''
  const pattern = new RegExp('(?:' + text + RegExp.escape(rpcPath) + ')\\b')
  return globSync('apps/admin/{src,e2e}/**/*.{ts,tsx}')
    .filter((file) => statSync(file).isFile())
    .sort()
    .flatMap((file) => {
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => (pattern.test(line) ? [i + 1] : []))
      return lines.length ? [{ file: file.replaceAll('\\', '/'), lines }] : []
    })
}

async function httpPluginHints(module: string) {
  return withSourceReader(process.cwd(), async (read) => {
    const source = (await read([module], [])).get(module)
    return source?.imports
      .filter(ts.isStringLiteral)
      .map((node) => posix.join(posix.dirname(module), node.text))
      .filter((path) => path.startsWith('apps/api/src/http/plugins/') && existsSync(path))
  })
}

async function loadContracts(checked?: readonly string[]) {
  const driftedFiles =
    checked ?? (await syncRegistries({ rootDir: process.cwd(), check: true })).driftedFiles
  const stale = driftedFiles.filter(
    (p) => p.startsWith('libs/contract/') || p.endsWith('/routers.gen.ts'),
  )
  if (stale.length) {
    throw new Error('注册表已过期，' + stale.join('、'))
  }
  if (resolve(import.meta.dirname, '../..') !== process.cwd()) {
    throw new Error('请在当前工程根目录运行本工程的 context 脚本。')
  }
  return import('../../libs/contract/src/index.ts')
}

const lineOf = (node?: ts.Node) =>
  node && node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1

type Declaration = ts.VariableDeclaration | ts.FunctionDeclaration

function serviceHint(node: ts.Node) {
  if (ts.isIfStatement(node)) {
    const branch = node.thenStatement
    const first = ts.isBlock(branch) ? branch.statements.at(0) : branch
    if (first && ts.isReturnStatement(first) && !node.elseStatement) {
      return { kind: 'guard', node } as const
    }
  }
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText() === 'event' &&
    ts.isStringLiteral(node.initializer)
  ) {
    return { kind: 'event', node } as const
  }
  if (!ts.isCallExpression(node)) {
    return
  }
  const callee = node.expression
  if (ts.isIdentifier(callee) && callee.text.endsWith('Repo')) {
    return { kind: 'repo', node, callee } as const
  }
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text === 'onAfterCommit') {
      return { kind: 'afterCommit', node } as const
    }
    if (callee.name.text === 'record' && callee.expression.getText() === 'audit') {
      return { kind: 'audit', node } as const
    }
    if (callee.name.text === 'withTransaction') {
      return { kind: 'transaction', node: callee } as const
    }
  }
}

// 清单只提供领域内的源码位置，不根据名称将调用归因到操作，也不输出实参或源码。
export async function readSideEffectHints(domains: readonly Domain[]) {
  const paths = domains
    .filter((d) => d.files.includes('service.ts'))
    .map((d) => d.backend + '/service.ts')
  return withSourceReader(process.cwd(), async (read) => {
    const files = await read(paths, [])
    return paths.map((file) => {
      const source = files.get(file)
      const hints: { kind: string; line: number }[] = []
      function visit(node: ts.Node) {
        const hit = serviceHint(node)
        if (hit && hit.kind !== 'guard') {
          hints.push({ kind: hit.kind, line: lineOf(hit.node)! })
        }
        node.forEachChild(visit)
      }
      if (source) {
        visit(source)
      }
      return { file, hints: source ? hints : null }
    })
  })
}

// 只跟随同文件顶层函数的直接调用。名称只用于缩小候选范围，局部遮蔽要由 MCP 定义位置排除。
async function serviceHints(file: string, entry: Declaration, locations: Locations) {
  const source = entry.getSourceFile()
  const locals = new Map<string, Declaration>()
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.body && statement.name) {
      locals.set(statement.name.text, statement)
    } else if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) {
        if (ts.isIdentifier(variable.name) && variable.initializer) {
          locals.set(variable.name.text, variable)
        }
      }
    }
  }
  const hints: { file: string; symbol: string; line: number; kind: string; text: string }[] = []
  const repoCalls: ts.Identifier[] = []
  const seen = new Set<Declaration>()
  async function collect(declaration: Declaration): Promise<void> {
    if (seen.has(declaration)) {
      return
    }
    seen.add(declaration)
    const symbol = declaration.name!.getText()
    const calls: ts.Identifier[] = []
    function add(kind: string, node: ts.Node) {
      const snippet = node.getText().replaceAll(/\s+/g, ' ')
      const text = snippet.length > 240 ? snippet.slice(0, 239) + '…' : snippet
      hints.push({ file, symbol, line: lineOf(node)!, kind, text })
    }
    function visit(node: ts.Node) {
      const hint = serviceHint(node)
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        locals.has(node.expression.text)
      ) {
        calls.push(node.expression)
      } else if (hint) {
        add(hint.kind, hint.node)
        if (hint.kind === 'repo') {
          repoCalls.push(hint.callee)
        }
      }
      node.forEachChild(visit)
    }
    visit(declaration)
    await Promise.all(
      calls.map(async (call) => {
        const target = locals.get(call.text)!
        if (seen.has(target)) {
          return
        }
        const defs = await locations('definition', file, call)
        const def = defs.at(0)
        if (
          defs.length === 1 &&
          def?.file === file &&
          source.getPositionOfLineAndCharacter(def.line - 1, def.column - 1) ===
            target.name!.getStart()
        ) {
          await collect(target)
        }
      }),
    )
  }
  await collect(entry)
  return { sourceHints: hints.sort((a, b) => a.line - b.line), repoCalls }
}

// 对照实际导出的对象身份，保留同一 Schema 的别名。只投影传输方向的顶层字段，不展开联合分支。
function schemaHints(
  contracts: Awaited<ReturnType<typeof loadContracts>>,
  schemas: { '~standard': object }[] | undefined,
  direction: 'input' | 'output',
) {
  return (schemas ?? []).map((schema) => {
    const names = Object.entries(contracts).flatMap(([key, value]) =>
      value === schema ? [key] : [],
    )
    const type = 'type' in schema && typeof schema.type === 'string' ? schema.type : null
    const base = { exports: names, type, fields: null, required: null }
    const standard = schema['~standard']
    if (!('jsonSchema' in standard)) {
      return base
    }
    try {
      const converter =
        standard.jsonSchema as (typeof contracts.UuidSchema)['~standard']['jsonSchema']
      const json = converter[direction]({ target: 'draft-2020-12' })
      if (!json.properties || typeof json.properties !== 'object') {
        return base
      }
      return { ...base, fields: Object.keys(json.properties), required: json.required ?? [] }
    } catch {
      return { ...base, reason: '无法转换顶层 Schema。' }
    }
  })
}

// 两个查询共用实际装配的作用域、审计和错误映射。单查只展开命中操作的 Schema。
export async function loadOperationCatalog(checked?: readonly string[]) {
  const contracts = await loadContracts(checked)
  const {
    CONTRACT_SCOPE_ENTRIES,
    getAccessMeta,
    getOpenAPIMeta,
    collectAuditedRoutes,
    adminContract,
  } = contracts
  const audits = new Map(collectAuditedRoutes(adminContract).map((audit) => [audit.route, audit]))
  return (domain: Domain) => {
    const operations = CONTRACT_SCOPE_ENTRIES.flatMap(({ scope, router, openApi }) => {
      const routes: Parameters<typeof collectAuditedRoutes>[0] = router
      return Object.entries(routes[domain.key] ?? {}).map(([name, procedure]) => ({
        scope,
        name,
        procedure,
        openApi,
      }))
    })
    return operations.map(({ scope, name, procedure, openApi }) => {
      const route = domain.key + '.' + name
      const rpcPath = '/api/rpc/' + [scope, domain.key, name].map(encodeURIComponent).join('/')
      const meta = getOpenAPIMeta(procedure)
      const audit = scope === 'admin' && audits.get(route)
      const def = procedure['~orpc']
      const statuses: Readonly<Record<string, number>> = contracts.ALL_ERROR_STATUS_MAP
      return {
        scope,
        name,
        facts: () => ({
          id: scope + '.' + route,
          access: getAccessMeta(procedure),
          audit: audit ? { resourceType: audit.resourceType, action: audit.action } : null,
          contractRoute: {
            method: meta?.method,
            path: meta?.path,
            summary: meta?.summary,
            successStatus: meta?.successStatus,
            openApi,
          },
          rpc: { method: 'POST', path: rpcPath },
          declaredErrors: Object.keys(def.errorMap).map((code) => ({
            code,
            status: Object.hasOwn(statuses, code) ? statuses[code] : null,
          })),
          schemaHints: {
            input: schemaHints(contracts, def.inputSchemas, 'input'),
            output: schemaHints(contracts, def.outputSchemas, 'output'),
          },
        }),
      }
    })
  }
}

export async function readOperation(domain: Domain, selector: string, transitions?: Transitions) {
  const routerFile = domain.backend + '/router.ts'
  if (!domain.contract || !domain.files.includes('router.ts')) {
    const module = domain.files.includes('module.ts') ? domain.backend + '/module.ts' : undefined
    return {
      status: 'unsupported',
      selector,
      reason: '该领域没有标准 oRPC 切片，请检查模块贡献及独立 HTTP 插件。',
      module,
      httpPluginHints: module && (await httpPluginHints(module)),
    }
  }
  // 只在明确请求操作时加载声明式契约。路由、服务与调用方始终只读源码。
  const catalog = await loadOperationCatalog().catch((error: unknown) => ({
    status: 'partial',
    selector,
    reason: '请检查 pnpm run gen:check。' + errorMessage(error),
  }))
  if ('reason' in catalog) {
    return catalog
  }
  const operations = catalog(domain)
  const qualified = ({ scope, name }: (typeof operations)[number]) => scope + '.' + name
  const matches = operations.filter((op) => selector === op.name || selector === qualified(op))
  const match = matches.at(0)
  if (!match || matches.length > 1) {
    const candidates = match ? matches : operations
    throw new Error(
      (match ? '存在同名操作，请指定作用域' : '未找到操作') +
        '，可选：' +
        (candidates.map(qualified).join('、') || '无，请检查 pnpm run gen:check'),
    )
  }
  const { scope, name } = match
  const contractFile = domain.contract + '/' + scope + '.ts'
  const route = domain.key + '.' + name
  const contractFacts = match.facts()
  const facts = {
    ...contractFacts,
    sourceHints: null,
    transitionHints: transitions ? null : undefined,
    frontendTextHints: frontendHints(scope, route, contractFacts.rpc.path),
    limits:
      '错误码为契约声明（含通用错误），字段仅为顶层线索。直接调用限当前 TypeScript 项目。源码片段和状态写入线索限服务与同文件直接调用的辅助函数，可能含其他入口的分支，实际副作用未知。未发现线索不能排除其他写入。管理台文本命中和领域测试均为线索，实际选测请按改动运行 verify --plan。',
  }
  return withSourceReader(process.cwd(), async (read) => {
    const problems: string[] = []
    const files = await read(
      [contractFile, routerFile].filter((file) => existsSync(file)),
      problems,
    )
    const contract = files.get(contractFile)
    const router = files.get(routerFile)
    const declaration = contract && operationProperty(contract, 'contract', name)
    const handler = router && operationProperty(router, scope + 'Router', name)
    const details = {
      ...facts,
      contract: { file: contractFile, line: lineOf(declaration) },
      router: { file: routerFile, line: lineOf(handler) },
    }
    const call = handler && serviceCall(handler)
    if (!declaration || !call) {
      return {
        ...details,
        status: 'partial',
        reason: problems[0] || '无法唯一定位契约或路由的直接服务调用，请核对源码。',
      }
    }
    try {
      const trace = await withLocations((locations) =>
        traceService(read, routerFile, call, locations, transitions),
      )
      return { ...details, ...trace }
    } catch (error) {
      return { ...details, status: 'partial', reason: errorMessage(error) }
    }
  })
}
