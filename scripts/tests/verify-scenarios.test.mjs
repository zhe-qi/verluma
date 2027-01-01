import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { parseSync } from 'vite-plus'
import { expect, it, onTestFinished } from 'vitest'

import { uiScenarios } from '../verify/scenarios.ts'

const root = resolve(import.meta.dirname, '../..')
const ai = 'apps/admin/src/features/ai/'
const context = 'apps/admin/src/features/context-engine/'
const assistant = 'apps/admin/e2e/ai-assistant.spec.ts'
const dictionary = 'apps/admin/e2e/ai-dict-run.spec.ts'
const reader = context + 'reader-catalog.browser.test.tsx'
const messages = ai + 'chat-messages.browser.test.tsx'
const evidence = context + 'step-evidence.browser.test.tsx'
const receipts = ai + 'receipts.browser.test.tsx'

it('目录仅交接连续两问，资料回答还覆盖原文复读、评估与聊天回放', () => {
  const e2e = [{ file: assistant, tags: ['@reader-catalog'] }]
  expect(uiScenarios(context + 'reader-catalog.tsx')).toEqual({ browser: [reader], e2e })
  expect(uiScenarios(context + 'document-answer.tsx')).toEqual({
    browser: [
      reader,
      context + 'index.browser.test.tsx',
      context + 'assessment.browser.test.tsx',
      messages,
    ],
    e2e,
  })
  expect(uiScenarios(reader)).toBeUndefined()
  expect(uiScenarios(context + 'reader-catalog-extra.tsx')).toBeUndefined()
  expect(uiScenarios(ai + 'use-assistant-runtime.ts')).toBeUndefined()
})

it('消息保留撤权、历史、流式交接和审批，抽屉整体验证只扩大到助手文件', () => {
  const chat = uiScenarios(ai + 'chat-messages.tsx')
  expect(chat.browser).toContain(messages)
  expect(chat.e2e).toEqual([
    {
      file: assistant,
      tags: ['@reader-catalog', '@history', '@revocation', '@stream', '@approval'],
    },
  ])
  expect(uiScenarios(ai + 'assistant-thread.tsx')).toEqual({
    browser: chat.browser,
    e2e: [{ file: assistant, tags: [] }],
  })
  expect(uiScenarios(ai + 'approval.ts').e2e).toEqual([{ file: assistant, tags: ['@approval'] }])
})

it('资料确认同时保留撤回与回执交接，区分字典任务和表单提交', () => {
  const browser = [evidence, receipts]
  expect(uiScenarios(context + 'step-evidence.tsx')).toEqual({
    browser,
    e2e: [{ file: dictionary, tags: ['@step-evidence'] }],
  })
  expect(uiScenarios(ai + 'use-dict-run.tsx')).toEqual({
    browser,
    e2e: [
      { file: dictionary, tags: [] },
      { file: assistant, tags: ['@dict-receipts'] },
    ],
  })
  expect(uiScenarios(ai + 'use-form-run.ts')).toEqual({
    browser,
    e2e: [{ file: assistant, tags: ['@receipts'] }],
  })
})

// 只读静态声明，不加载页面脚本或收集 Playwright。
function titles(file) {
  const parsed = parseSync(file, readFileSync(join(root, file), 'utf8'))
  expect(parsed.errors).toEqual([])
  const result = []
  function visit(statements) {
    for (const { expression } of statements) {
      if (expression?.type !== 'CallExpression') {
        continue
      }
      const { callee, arguments: args } = expression
      if (callee.name === 'test' && typeof args[0]?.value === 'string') {
        result.push(args[0].value)
      } else if (callee.object?.name === 'test' && callee.property?.name === 'describe') {
        visit(args.at(-1).body.body)
      }
    }
  }
  visit(parsed.program.body)
  return result
}

it('完整模板的映射路径和标签均有效，关键交接各只匹配一个业务用例', () => {
  const declarations = new Map([
    [assistant, titles(assistant)],
    [dictionary, titles(dictionary)],
  ])
  const matched = (file, tag) =>
    declarations.get(file).filter((title) => title.split(/\s+/).includes(tag))
  expect(matched(assistant, '@reader-catalog')).toEqual([expect.stringContaining('连续两问')])
  expect(matched(dictionary, '@step-evidence')).toEqual([expect.stringContaining('换版不自动预填')])
  for (const path of [
    context + 'reader-catalog.tsx',
    context + 'document-answer.tsx',
    context + 'step-evidence.tsx',
    ai + 'chat-messages.tsx',
    ai + 'assistant-thread.tsx',
    ai + 'approval.ts',
    'apps/admin/src/components/ai-elements/confirmation.tsx',
    ai + 'use-dict-run.tsx',
    ai + 'dict-run-bridge.ts',
    ai + 'use-form-run.ts',
  ]) {
    const { browser, e2e } = uiScenarios(path)
    expect([path, ...browser].filter((file) => !existsSync(join(root, file)))).toEqual([])
    for (const { file, tags } of e2e) {
      expect(declarations.has(file)).toBe(true)
      expect(tags.filter((tag) => matched(file, tag).length === 0)).toEqual([])
    }
  }
})

it('基线与当前声明逐段对照，单条和多条返回新行号，共享或不确定变更回退整文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verluma-cases-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const spec = [
    "const shared = '辅助'",
    "test.describe('中文组', () => {",
    '  test.beforeEach(() => { reset() })',
    "  test('第一问 @history', async () => {",
    "    expect('中文 😀').toBe('正文')",
    '  })',
    "  test('第二问', { tag: '@history' }, async () => { check() })",
    '})',
    "for (const n of [1, 2]) test('参数' + n, () => { verify(n) })",
    '',
  ].join('\n')
  const first = spec.replace('    expect(', '    await ready()\n    expect(')
  const combined = "test('甲', () => { run() }); test('乙', () => { next() })"
  const serial = "test.describe.configure({ mode: 'serial' })\n" + spec
  const actual = readFileSync(join(root, assistant), 'utf8')
  const cases = [
    [
      actual,
      actual.replace('@reader-catalog', '@other'),
      [actual.split('@reader-catalog')[0].split('\n').length],
    ],
    [spec, first, [4]],
    [spec, first.replace('check()', 'recheck()'), [4, 8]],
    [spec, spec.replace('第二问', '再问'), [7]],
    [spec, spec.replace('辅助', '调整')],
    [spec, first.replace('reset()', 'setup()')],
    [spec, spec.replace('verify(n)', 'verify(n + 1)')],
    [spec, spec.replace(/  test\('第二问.*\n/, '')],
    [first, spec],
    [combined, combined.replace('run()', 'changed()')],
    [serial, serial.replace('check()', 'recheck()')],
    [spec, spec.replace('check()', 'check(')],
    [spec, spec],
    [spec, null],
    [null, spec],
  ]
  const files = cases.map((_, i) => '场景 ' + i + '.spec.ts')
  git('init', '-q')
  for (const [i, [before]] of cases.entries()) {
    if (before) {
      writeFileSync(join(dir, files[i]), before)
    }
  }
  git('add', '.')
  const base = git('write-tree')
  for (const [i, [, after]] of cases.entries()) {
    if (after) {
      writeFileSync(join(dir, files[i]), after)
    } else {
      rmSync(join(dir, files[i]))
    }
  }
  const module = pathToFileURL(join(root, 'scripts/verify/scenarios.ts')).href
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { changedCases } from '${module}'
    const files = ${JSON.stringify(files)}
    console.log(JSON.stringify(files.map(file => changedCases(file, '${base}'))))
  `,
    ],
    { cwd: dir, encoding: 'utf8' },
  )
  expect(JSON.parse(output)).toEqual(cases.map(([, , lines]) => lines ?? null))
})
