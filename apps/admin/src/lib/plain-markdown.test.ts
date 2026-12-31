import { expect, test } from 'vitest'

import { isPlainMarkdownLine } from './plain-markdown'

test('中英文普通正文可以直接显示', () => {
  for (const text of ['操作完成。', '共 3 条，已全部处理！', 'Task completed.', '2026 年']) {
    expect(isPlainMarkdownLine(text)).toBe(true)
  }
})

test('存在排版、自动链接或空白歧义时保留 Markdown 解析', () => {
  for (const text of [
    '',
    '第一行\n第二行',
    '    code',
    'a  b',
    'end ',
    '1. 标题',
    '1) 标题',
    'a **b**',
    'a_b',
    '# 标题',
    '<em>内容</em>',
    '![图](url)',
    '链接 https://example.com',
    'WWW.example.com',
    'a@example.com',
    'A &amp; B',
    'a | b',
    '~~删除~~',
    'a `code`',
  ]) {
    expect(isPlainMarkdownLine(text)).toBe(false)
  }
})
