import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { runScript, trySync } from '../effect-script.ts'

const read = (path: string) => readFileSync(path, 'utf8')
const pnpm = (...args: string[]) =>
  execFileSync('pnpm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const compact = (text: string) => text.replaceAll(/\s+/g, '')
const skillPath = (name: string) => '.agents/skills/' + name + '/SKILL.md'

function checkDocs() {
  const skills = globSync('.agents/skills/*/SKILL.md')
  const guides = [
    'AGENTS.md',
    'apps/admin/AGENTS.md',
    'llms.txt',
    'docs/testing.md',
    'docs/ai-workflow.md',
    ...skills,
  ]
  for (const name of [
    'new-vertical-slice',
    'admin-crud-page',
    'extend-existing-feature',
    'add-optional-module',
    'debug-runtime',
    'write-service-test',
    'optimize-query',
  ]) {
    assert.ok(existsSync(skillPath(name)), '缺少技能 ' + name)
  }
  const ai = existsSync('apps/api/src/features/ai/module.ts')
  assert.equal(existsSync(skillPath('extend-ai-capability')), ai, 'AI 技能与安装模块不一致')
  assert.equal(
    Boolean(JSON.parse(read('package.json')).scripts['ai:eval']),
    ai,
    'AI 评估命令与安装模块不一致',
  )
  for (const file of guides) {
    const source = read(file)
    for (const [, href] of source.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!href || /^(?:[a-z]+:|#|\/)/i.test(href)) {
        continue
      }
      const [path, anchor] = href.split('#')
      const target = resolve(dirname(file), path!)
      assert.ok(existsSync(target), file + ' 引用不存在的 ' + href)
      if (anchor && target.endsWith('.md')) {
        const headings = [...read(target).matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
          match[1]!
            .trim()
            .toLowerCase()
            .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
            .replaceAll(/\s+/g, '-'),
        )
        assert.ok(headings.includes(anchor), file + ' 引用不存在的章节 ' + href)
      }
    }
  }
  for (const file of [
    ...guides,
    ...globSync('apps/docs/content/docs/**/*.mdx'),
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
  return skills.length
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
await runScript(
  trySync(() => {
    const skills = checkDocs()
    const components = checkComponents()
    smoke()
    console.log(
      '✓ 已核验 ' + skills + ' 个技能入口、' + components + ' 个组件、文档引用与开发命令。',
    )
  }),
)
