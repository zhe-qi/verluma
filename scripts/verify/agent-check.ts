import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import * as ts from 'typescript/ast'
import { createFileSystemLayer } from 'typescript/fs'
import { API, SymbolFlags, flattenDiagnosticMessage } from 'typescript/sync'

import { unwrapExpression } from '@verluma/registry-plugin/ast'

import { runScript, trySync } from '../effect-script.ts'

const read = (path: string) => readFileSync(path, 'utf8')
const pnpm = (...args: string[]) =>
  execFileSync('pnpm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const compact = (text: string) => text.replaceAll(/\s+/g, '')
const skillPath = (name: string) => '.agents/skills/' + name + '/SKILL.md'

const withoutExamples = (source: string) =>
  source.replaceAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*\r?$/gm, '')

const markdownText = (path: string) => withoutExamples(read(path))

export function checkDocumentLinks(file: string, contentRoot?: string) {
  const source = markdownText(file)
  const links = /\]\(([^)\s]+)\)|\b(?:href|src)\s*=\s*["']([^"'\s]+)["']/g
  for (const [, markdown, attribute] of source.matchAll(links)) {
    // README 在站外使用完整网址。模板仓可以直接对照同一版本的 MDX，不依赖已发布的站点。
    const href = (markdown || attribute || '').replace(/^https:\/\/zheqi\.mom\//i, '/')
    if (!href || /^[a-z]+:/i.test(href)) {
      continue
    }
    const [location = '', anchor] = href.split('#')
    const [path = ''] = location.split('?')
    let target = path ? resolve(dirname(file), path) : resolve(file)
    if (path.startsWith('/')) {
      if (!contentRoot || !/^\/(?:docs(?:\/|$)|blog\/)/.test(path)) {
        continue
      }
      // 文档站的绝对路由可以对应单页，也可以对应目录首页。
      const stem = join(contentRoot, path)
      target = existsSync(stem + '.mdx') ? stem + '.mdx' : join(stem, 'index.mdx')
    }
    assert.ok(existsSync(target), file + ' 引用不存在的 ' + href)
    if (anchor && /\.mdx?$/.test(target)) {
      const headings = [...markdownText(target).matchAll(/^#{1,6}[ \t]+(.+)$/gm)].map((match) =>
        match[1]!
          .trim()
          .toLowerCase()
          .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
          // 标题「Docker / 外部基础设施」去掉斜线后，两个空格各自生成一个连字符。
          .replaceAll(' ', '-'),
      )
      assert.ok(headings.includes(decodeURIComponent(anchor)), file + ' 引用不存在的章节 ' + href)
    }
  }
}

export function checkRootGuide(
  source: string,
  scripts: Record<string, string>,
  file = 'AGENTS.md',
) {
  // 只检查显式的根脚本，避免把 pnpm 内置命令和子包命令当作根脚本。
  for (const [, name] of source.matchAll(/`pnpm run ([\w:.-]+)(?=[ `])/g)) {
    assert.ok(Object.hasOwn(scripts, name!), file + ' 引用了不存在的根脚本 ' + name)
  }
}

const effectGuide = 'apps/api/node_modules/effect/AGENTS.md'
const core = 'AGENTS.md#核心工程约定'
const modules = 'AGENTS.md#模块边界'
const verification = 'AGENTS.md#验证'
const migration = 'docs/security.md#数据库与迁移边界'

// 只约束任务应指向的规则来源。具体步骤、链接文字和示例由各技能维护。
const skillLinks = {
  'new-vertical-slice': [core, modules, verification, skillPath('safe-db-migration')],
  'admin-crud-page': ['apps/admin/AGENTS.md#技术栈与核心约束', modules, verification],
  'extend-existing-feature': [modules, verification],
  'add-optional-module': [modules, verification],
  'debug-runtime': [verification],
  'write-service-test': [verification],
  'optimize-query': ['docs/ai-workflow.md#查询成本回归'],
  'ast-codemod': [core, verification],
  'effect-ts': [core, effectGuide],
  'safe-db-migration': [core, migration],
  'enable-multi-tenant': [core, modules, verification, migration],
  'cedar-policy': [core, modules, 'docs/security.md#按操作授权与切换'],
}

export function checkGuideConventions(load: (file: string) => string, ai: boolean) {
  const root = withoutExamples(load('AGENTS.md')).replaceAll(/<!--[\s\S]*?-->/g, '')
  const { scripts } = JSON.parse(load('package.json'))
  checkRootGuide(root, scripts)
  const packages = [
    'libs/authz/package.json',
    'apps/admin/package.json',
    'libs/db/package.json',
  ].map((file) => ({
    file,
    ...(JSON.parse(load(file)) as { name: string; scripts: Record<string, string> }),
  }))

  // 章节存在并不保证仍给出了正确的同步命令，尤其是同步与只读校验都能正常执行。
  function packageCommand(file: string, script: string) {
    const pkg = packages.find((p) => p.file === file)
    assert.ok(pkg && Object.hasOwn(pkg.scripts, script), file + ' 缺少脚本 ' + script)
    return 'pnpm --filter ' + pkg.name + ' ' + script
  }
  const sections = root.split(/^## /m)
  for (const [heading, entries] of Object.entries({
    核心工程约定: [effectGuide],
    模块边界: [
      'libs/contract/src/domains/<domain>/permissions.ts',
      'pnpm run gen',
      'pnpm run gen:check',
      packageCommand('libs/authz/package.json', 'authz:sync'),
      packageCommand('apps/admin/package.json', 'routes:generate'),
      packageCommand('apps/admin/package.json', 'i18n:compile'),
    ],
    验证: ['pnpm run verify --changed --plan', 'pnpm run verify --changed'],
  })) {
    const section = sections.find((part) => part.split(/\r?\n/, 1)[0]?.trim() === heading)
    for (const entry of entries) {
      assert.ok(section?.includes('`' + entry + '`'), 'AGENTS.md#' + heading + ' 缺少 ' + entry)
    }
  }

  const required: Record<string, string[]> = { ...skillLinks }
  if (scripts['test:scope']) {
    required['initialize-verluma'] = [core, modules, verification, migration]
  }
  if (ai) {
    required['extend-ai-capability'] = [
      core,
      modules,
      verification,
      'docs/security.md#业务数据助手与文件',
    ]
  }
  for (const [name, targets] of Object.entries(required)) {
    const file = skillPath(name)
    const source = load(file).replaceAll(/<!--[\s\S]*?-->/g, '')
    checkRootGuide(source, scripts, file)
    // 仅检查这些子包明确命名的任务，保留 pnpm exec 等内置命令。
    for (const [, pkg, script] of source.matchAll(
      /\bpnpm --filter (\S+) (?:run )?([\w.-]+:[\w:.-]+|typecheck)(?=[`\s]|$)/g,
    )) {
      const manifest = packages.find((p) => p.name === pkg)
      if (manifest) {
        assert.ok(
          Object.hasOwn(manifest.scripts, script!),
          file + ' 引用了不存在的脚本 ' + pkg + ' ' + script,
        )
      }
    }
    // 这两种旧写法会漏掉工作区过滤器，或将完整 CI 变成普通任务的固定步骤。
    const stale =
      /(?:^[ \t]*|`)(?:pnpm (?:run )?(?:check:ci|authz:sync)|authz:sync)(?=[`\s]|$)/m.exec(source)
    if (stale) {
      assert.fail(file + ' 请改为引用根指引，移除 ' + stale[0].trim())
    }
    const links = new Set(
      [...withoutExamples(source).matchAll(/\]\(([^)\s]+)\)/g)].map(([, href]) =>
        resolve(dirname(file), decodeURIComponent(href!)),
      ),
    )
    for (const target of targets) {
      assert.ok(links.has(resolve(target)), file + ' 需要引用 ' + target)
    }
  }
  return Object.keys(required)
}

function* guideExamples(file: string, source: string) {
  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!)
    if (!fence) {
      continue
    }
    const marker = fence[1]!
    const [language = '', kind, ...extra] = fence[2]!.trim().split(/\s+/)
    const start = ++i
    // 同时跳过其他语言的围栏，避免把 Markdown 演示中的嵌套代码块当作示例。
    const end = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$')
    while (i < lines.length && !end.test(lines[i]!)) {
      i++
    }
    if (!/^(?:ts|typescript|tsx)$/i.test(language)) {
      continue
    }

    const location = file + ':' + start
    assert.ok(i < lines.length, location + ' 的 TypeScript 代码块未闭合')
    assert.ok(
      !extra.length &&
        (kind === 'api' || kind === 'admin' || kind === 'fragment' || kind === 'pseudo'),
      location + ' 的 TypeScript 示例须标注 api、admin、fragment 或 pseudo',
    )
    const code = lines.slice(start, i).join('\n')
    assert.ok(code.trim(), location + ' 的 TypeScript 示例为空')
    const tsx = language.toLowerCase() === 'tsx'
    assert.ok(!tsx || kind !== 'api', location + ' 的 API 项目不支持 TSX')
    yield {
      file,
      line: start + 1,
      kind,
      code,
      app: kind === 'admin' || tsx ? 'admin' : 'api',
      extension: tsx ? 'tsx' : 'ts',
    }
  }
}

export function checkGuideExamples(documents: { file: string; source: string }[]) {
  const counts = { api: 0, admin: 0, fragment: 0, pseudo: 0 }
  const examples = documents.flatMap(({ file, source }) => [...guideExamples(file, source)])
  const files = new Map<string, (typeof examples)[number]>()
  for (const example of examples) {
    counts[example.kind]++
    if (example.kind === 'pseudo') {
      continue
    }
    files.set(
      resolve('apps', example.app, 'src', 'agent-example-' + files.size + '.' + example.extension),
      example,
    )
  }
  if (!files.size) {
    return counts
  }

  // 内存文件参与真实项目的模块解析，每个代码块单独成模块，不写入工作区。
  const api = new API()
  try {
    using snapshot = api.createSnapshot({
      fileSystem: createFileSystemLayer([...files].map(([path, example]) => [path, example.code])),
      openFiles: [...files.keys()],
    })
    const errors: string[] = []
    for (const [path, { file, line, kind, app }] of files) {
      const project = snapshot.getDefaultProjectForFile(path)
      const config = app === 'admin' ? 'apps/admin/tsconfig.app.json' : 'tsconfig.json'
      assert.ok(
        project?.configFileName === resolve(config),
        file + ':' + line + ' 未加载 ' + config,
      )
      const { program } = project
      const diagnostics = [
        ...program.getSyntacticDiagnostics(path),
        ...(kind === 'fragment' ? [] : program.getSemanticDiagnostics(path)),
      ]
      for (const diagnostic of diagnostics) {
        const row = line + (diagnostic.startPosition?.line ?? 0)
        const column = 1 + (diagnostic.startPosition?.character ?? 0)
        errors.push(
          `${file}:${row}:${column} TS${diagnostic.code} ${flattenDiagnosticMessage(diagnostic, '\n')}`,
        )
      }
    }
    if (errors.length) {
      throw new Error(errors.join('\n'))
    }
    return counts
  } finally {
    api.close()
  }
}

function checkDocs() {
  const { scripts } = JSON.parse(read('package.json'))
  const skills = globSync('.agents/skills/*/SKILL.md')
  const contentRoot = 'apps/docs/content'
  const pages = globSync(contentRoot + '/docs/**/*.mdx')
  const guides = new Set([
    'AGENTS.md',
    'apps/admin/AGENTS.md',
    'llms.txt',
    'README.md',
    'README.en.md',
    ...globSync('apps/docs/README.md'),
    ...globSync('apps/{api,admin}/src/features/**/README.md'),
    'docs/testing.md',
    'docs/ai-workflow.md',
    ...globSync('docs/*.md'),
    ...skills,
  ])
  for (const name of Object.keys(skillLinks)) {
    assert.ok(existsSync(skillPath(name)), '缺少技能 ' + name)
  }
  // 外部适配器必须保留同名测试文件，具体调用和取消行为由 CI 中的 Vitest 验证。
  for (const adapter of ['storage', 'redis', 'hatchet', 'ai']) {
    const base = 'apps/api/src/infra/' + adapter + '.layer'
    if (existsSync(base + '.ts')) {
      assert.ok(existsSync(base + '.test.ts'), '缺少适配器回归测试 ' + base + '.test.ts')
    }
  }
  const ai = existsSync('apps/api/src/features/ai/module.ts')
  assert.equal(existsSync(skillPath('extend-ai-capability')), ai, 'AI 技能与安装模块不一致')
  assert.equal(Boolean(scripts['ai:eval']), ai, 'AI 评估命令与安装模块不一致')
  for (const file of [...guides, ...pages]) {
    checkDocumentLinks(file, pages.length ? contentRoot : undefined)
  }
  for (const file of [
    ...guides,
    ...pages,
    'scripts/dev/logs.ts',
    'scripts/codegen/ast-codemod.ts',
  ]) {
    assert.doesNotMatch(
      read(file),
      /pnpm (?:test|logs|codemod) --\s/,
      file + ' 包含失效的参数分隔符',
    )
  }
  const slice = read(skillPath('new-vertical-slice'))
  for (const [, domain, symbol] of slice.matchAll(/`([a-z-]+)\/logic\.ts` 的 `(\w+)`/g)) {
    const path = 'apps/api/src/features/' + domain + '/logic.ts'
    assert.match(
      read(path),
      new RegExp('^export (?:function|const) ' + RegExp.escape(symbol!) + '\\b', 'm'),
      path + ' 缺少示例导出 ' + symbol,
    )
  }
  const versions = read('docs/versions.md')
  const catalog = read('pnpm-workspace.yaml')
  for (const dependency of ['effect', 'better-auth', '@orpc/contract']) {
    const row = versions
      .split('\n')
      .find((line) =>
        line.includes(dependency === '@orpc/contract' ? '@orpc/*' : '\x60' + dependency + '\x60'),
      )
    const version = catalog
      .split('\n')
      .find((line) => line.replaceAll("'", '').startsWith('  ' + dependency + ': '))
      ?.split(': ')[1]
    assert.ok(
      row && version && row.includes('\x60' + version + '\x60'),
      dependency + ' 版本基线与 catalog 不符',
    )
  }
  const exampleGuides = ['docs/ai-workflow.md', ...checkGuideConventions(read, ai).map(skillPath)]
  const examples = checkGuideExamples(exampleGuides.map((file) => ({ file, source: read(file) })))
  return { skills: skills.length, examples }
}

// 只从路由 yield* 的业务操作出发。通过项目符号穿透别名、转出和简单转发，
// 不要求内部函数、查询中的局部步骤或纯数据转换各自创建 span。
export function checkOperationSpans(
  routers = globSync('apps/api/src/features/**/router.ts'),
  sources: [string, string][] = [],
) {
  const api = new API()
  try {
    using snapshot = api.createSnapshot({
      fileSystem: createFileSystemLayer(sources.map(([path, text]) => [resolve(path), text])),
      openFiles: routers.map((file) => resolve(file)),
    })
    const errors: string[] = []
    let operations = 0
    for (const file of routers) {
      const project = snapshot.getDefaultProjectForFile(resolve(file))
      const router = project?.program.getSourceFile(resolve(file))
      assert(project && router, '无法解析路由 ' + file)
      const { checker } = project
      function symbol(node: ts.Node) {
        const value = checker.getSymbolAtLocation(node)
        return value && value.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(value) : value
      }
      function named(call: ts.CallExpression, method: string) {
        const fn = symbol(call.expression)
        const name = call.arguments.at(0)
        return (
          fn?.name === method &&
          /\/effect\/(?:dist|src)\/Effect(?:\.d)?\.ts$/i.test(String(fn.valueDeclaration?.path)) &&
          name &&
          (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) &&
          /^[a-zA-Z][\w-]*(?:\.[a-zA-Z][\w-]*)+$/.test(name.text)
        )
      }
      function traced(input: ts.Node, seen = new Set<ts.Node>()): boolean {
        const node = ts.isExpression(input) ? unwrapExpression(input) : input
        if (seen.has(node)) {
          return false
        }
        seen.add(node)
        if (
          ts.isArrowFunction(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node)
        ) {
          return !!node.body && traced(node.body, seen)
        }
        if (ts.isBlock(node)) {
          const returns = node.statements.filter(ts.isReturnStatement)
          return (
            returns.length === 1 && !!returns[0]?.expression && traced(returns[0].expression, seen)
          )
        }
        if (ts.isVariableDeclaration(node)) {
          return !!node.initializer && traced(node.initializer, seen)
        }
        if (ts.isCallExpression(node)) {
          if (ts.isCallExpression(node.expression)) {
            return !!named(node.expression, 'fn')
          }
          if (
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'pipe'
          ) {
            return (
              node.arguments.some((arg) => ts.isCallExpression(arg) && named(arg, 'withSpan')) ||
              traced(node.expression.expression, seen)
            )
          }
        }
        const callee = ts.isCallExpression(node) ? node.expression : node
        if (!ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) {
          return false
        }
        const target = symbol(callee)?.valueDeclaration
        if (!target || !String(target.path).includes('/apps/api/src/features/')) {
          return false
        }
        const declaration = target.resolve()
        return !!declaration && traced(declaration, seen)
      }
      function visit(node: ts.Node): void {
        if (ts.isYieldExpression(node) && node.asteriskToken && node.expression) {
          // 从管道起点解析业务操作，避免把 pipe 本身或后面的数据转换当成服务。
          let operation = unwrapExpression(node.expression)
          while (
            ts.isCallExpression(operation) &&
            ts.isPropertyAccessExpression(operation.expression) &&
            operation.expression.name.text === 'pipe'
          ) {
            operation = unwrapExpression(operation.expression.expression)
          }
          if (!ts.isCallExpression(operation)) {
            return node.forEachChild(visit)
          }
          const called = unwrapExpression(operation.expression)
          const target = symbol(called)?.valueDeclaration
          if (target && String(target.path).includes('/apps/api/src/features/')) {
            operations++
            const declaration = target.resolve()
            if (!declaration || !traced(declaration)) {
              const line =
                node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1
              errors.push(
                file +
                  ':' +
                  line +
                  ' ' +
                  called.getText() +
                  ' 需要具名 Effect.fn 或 withSpan（领域.操作）',
              )
            }
          }
        }
        node.forEachChild(visit)
      }
      visit(router)
    }
    if (errors.length) {
      throw new Error(errors.join('\n'))
    }
    return operations
  } finally {
    api.close()
  }
}

function checkComponents() {
  const admin = 'apps/admin/'
  const manifest: {
    components: { name: string; importPath: string; examples: { file: string; anchor: string }[] }[]
  } = JSON.parse(read(admin + 'component-manifest.json'))
  assert.ok(manifest.components.length, '组件清单不能为空')
  for (const { name, importPath, examples } of manifest.components) {
    assert.match(importPath, /^@\//)
    const file = ['.tsx', '.ts', '/index.tsx', '/index.ts']
      .map((ext) => admin + 'src/' + importPath.slice(2) + ext)
      .find((path) => existsSync(path))
    assert.ok(file, '找不到 ' + importPath)
    assert.match(
      read(file),
      new RegExp(
        '^export\\s+(?:(?:async\\s+)?function|const|class)\\s+' + RegExp.escape(name) + '\\b',
        'm',
      ),
      file + ' 未具名导出 ' + name,
    )
    assert.ok(examples.length, name + ' 缺少示例')
    for (const example of examples) {
      assert.ok(
        example.anchor.trim() &&
          compact(read(admin + example.file)).includes(compact(example.anchor)),
        example.file + ' 缺少示例 ' + example.anchor,
      )
    }
  }
  return manifest.components.length
}

function smoke() {
  const dir = mkdtempSync(join(tmpdir(), 'verluma-check-'))
  try {
    const file = join(dir, 'probe.ndjson')
    const event = {
      traceId: 'probe',
      timestamp: '2026-01-01T00:00:00Z',
      durationMs: 12,
      dbQueries: 1,
      txDurationMs: 0,
      warnings: [],
    }
    writeFileSync(
      file,
      [event, { ...event, traceId: 'other' }].map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
    const fixture = join(dir, 'probe.ts')
    writeFileSync(fixture, 'export const answer = parseInt("42")\n')
    for (const prefix of [[], ['--']]) {
      const output = pnpm('logs', ...prefix, '--file', file, '--trace', 'probe', '--json')
      assert.deepEqual(JSON.parse(output), event)
      const records = JSON.parse(
        pnpm('codemod', ...prefix, '--pattern', 'parseInt($A)', '--path', fixture, '--json'),
      )
      assert.equal(records.length, 1)
      assert.equal(records[0].text, 'parseInt("42")')
    }
    const test = 'apps/api/src/features/_template/template.test.ts'
    const files = JSON.parse(pnpm('exec', 'vp', 'test', 'list', test, '--filesOnly', '--json'))
    assert.deepEqual(
      files.map((item: { file: string }) => resolve(item.file)),
      [resolve(test)],
    )
    assert.match(pnpm('slice', 'agent-check-probe', '--dry-run', '--wire'), /modules\.gen\.ts/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await runScript(
    trySync(() => {
      const guidesOnly = process.argv.includes('--guides-only')
      if (!guidesOnly) {
        const operations = checkOperationSpans()
        assert(operations > 0, '未找到路由服务操作')
        console.log('✓ 已检查 ' + operations + ' 处服务操作追踪。')
      }
      if (process.argv.includes('--operations-only')) {
        return
      }
      const { skills, examples } = checkDocs()
      const components = checkComponents()
      if (!guidesOnly) {
        smoke()
      }
      console.log(
        '✓ 已核验 ' +
          skills +
          ' 个技能入口、' +
          components +
          ' 个组件和文档引用。' +
          `TypeScript 类型检查 ${examples.api + examples.admin} 例，片段语法检查 ${examples.fragment} 例，跳过伪代码 ${examples.pseudo} 例。` +
          (guidesOnly ? '' : '开发命令通过。'),
      )
    }),
  )
}
