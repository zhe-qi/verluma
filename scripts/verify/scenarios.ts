import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { parseSync } from 'vite-plus'

const ai = 'apps/admin/src/features/ai/'
const context = 'apps/admin/src/features/context-engine/'
const assistant = 'apps/admin/e2e/ai-assistant.spec.ts'
const dictionary = 'apps/admin/e2e/ai-dict-run.spec.ts'
const reader = context + 'reader-catalog.browser.test.tsx'
const evidence = context + 'step-evidence.browser.test.tsx'
const messages = ai + 'chat-messages.browser.test.tsx'
const home = ai + 'assistant-home.browser.test.tsx'
const layout = ai + 'assistant-layout.browser.test.tsx'
const receipts = ai + 'receipts.browser.test.tsx'

type Scenarios = { browser: string[]; e2e: { file: string; tags: string[] }[] }

// 只登记已经核对过的入口。保留原始目标，由规划器区分合法裁剪和缺失。
export function uiScenarios(path: string): Scenarios | undefined {
  switch (path) {
    case context + 'reader-catalog.tsx':
      return { browser: [reader], e2e: [{ file: assistant, tags: ['@reader-catalog'] }] }
    case context + 'document-answer.tsx':
      return {
        browser: [
          reader,
          context + 'index.browser.test.tsx',
          context + 'assessment.browser.test.tsx',
          messages,
        ],
        e2e: [{ file: assistant, tags: ['@reader-catalog'] }],
      }
    case ai + 'chat-messages.tsx':
      return {
        browser: [messages, home, layout],
        e2e: [
          {
            file: assistant,
            tags: ['@reader-catalog', '@history', '@revocation', '@stream', '@approval'],
          },
        ],
      }
    case ai + 'assistant-thread.tsx':
      return { browser: [messages, home, layout], e2e: [{ file: assistant, tags: [] }] }
    case ai + 'approval.ts':
    case 'apps/admin/src/components/ai-elements/confirmation.tsx':
      return { browser: [messages, home], e2e: [{ file: assistant, tags: ['@approval'] }] }
    case context + 'step-evidence.tsx':
      return {
        browser: [evidence, receipts],
        e2e: [{ file: dictionary, tags: ['@step-evidence'] }],
      }
    case ai + 'use-dict-run.tsx':
    case ai + 'dict-run-bridge.ts':
      return {
        browser: [evidence, receipts],
        e2e: [
          { file: dictionary, tags: [] },
          { file: assistant, tags: ['@dict-receipts'] },
        ],
      }
    case ai + 'use-form-run.ts':
      return {
        browser: [evidence, receipts],
        e2e: [{ file: assistant, tags: ['@receipts'] }],
      }
  }
}

// 只沿静态 describe 进入用例。循环、辅助函数、钩子等全部留在共享片段，
// 对照基线逐段比较，避免只看新行号时把删除的共享代码误归到相邻用例。
function splitCases(file: string, source: string) {
  const { program, errors } = parseSync(file, source)
  if (errors.length || /test\s*\.\s*describe\s*\.\s*(?:configure|serial)\b/.test(source)) {
    return
  }
  const cases: { start: number; text: string }[] = []
  const shared: string[] = []
  let offset = 0
  function visit(statements: typeof program.body) {
    for (const statement of statements) {
      if (
        statement.type !== 'ExpressionStatement' ||
        statement.expression.type !== 'CallExpression'
      ) {
        continue
      }
      const { callee, arguments: args } = statement.expression
      const title = args.at(0)
      const callback = args.at(-1)
      if (
        title?.type !== 'Literal' ||
        typeof title.value !== 'string' ||
        (callback?.type !== 'ArrowFunctionExpression' && callback?.type !== 'FunctionExpression') ||
        callback.body?.type !== 'BlockStatement'
      ) {
        continue
      }
      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.object.type === 'Identifier' &&
        callee.object.name === 'test' &&
        callee.property.name === 'describe'
      ) {
        visit(callback.body.body)
      } else if (callee.type === 'Identifier' && callee.name === 'test') {
        // 仅屏蔽标题和回调，额外参数可能在收集阶段执行，变更须扩大。
        shared.push(source.slice(offset, title.start), source.slice(title.end, callback.start))
        cases.push({ start: statement.start, text: source.slice(title.start, callback.end) })
        offset = callback.end
      }
    }
  }
  visit(program.body)
  shared.push(source.slice(offset))
  return { cases, shared }
}

export function changedCases(file: string, base = 'HEAD'): number[] | undefined {
  const previous = spawnSync('git', ['cat-file', 'blob', '--', base + ':./' + file], {
    encoding: 'utf8',
  })
  if (previous.status !== 0) {
    return
  }
  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch {
    // 文件已移除或无法读取，交给规划器处理整文件缺失。
    return undefined
  }
  if (previous.stdout === source) {
    return
  }
  const before = splitCases(file, previous.stdout)
  const after = splitCases(file, source)
  if (
    !before ||
    !after ||
    before.cases.length !== after.cases.length ||
    before.shared.some((text, i) => text !== after.shared[i])
  ) {
    return
  }
  const lines: number[] = []
  let line = 1
  let offset = 0
  for (const [i, { start, text }] of after.cases.entries()) {
    const distance = source.slice(offset, start).split('\n').length - 1
    const original = before.cases[i]!.text
    // 行号无法区分同行的多条声明。用例缩短时也保守处理，避免遗漏被删的检查。
    if ((i > 0 && distance === 0) || text.split('\n').length < original.split('\n').length) {
      return
    }
    line += distance
    offset = start
    if (text !== original) {
      lines.push(line)
    }
  }
  return lines.length ? lines : undefined
}
