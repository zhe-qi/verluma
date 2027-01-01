import { expect, it } from 'vitest'

import { locates, planSearch, reviewRelation } from './logic.ts'

const passage = (content: string) => ({ title: '制度', content })
const terms = ['dispatch_mode', '出库方式', '字典类型', '编码']
const rule = '出库方式的字典类型编码为 dispatch_mode'

it.each(['\n', '\r\n', '\n  ', '  \n\t'])('普通换行 %j 不能让半句成为独立依据', (gap) => {
  for (const [query, before, after] of [
    ['允许 ID-A001 报销', '不', '允许 ID-A001 报销。'],
    ['允许 ID-A001 报销', '未经审核不得', '允许 ID-A001 报销。'],
    ['允许 ID-A001 报销', '允许 ID-A001 报销', '的说法有误。'],
    ['超过 500.25 元需附 ID-A001', '不', '超过 500.25 元需附 ID-A001。'],
    ['费用上限为多少元', '费用上限为 500 元', '起，视类别另计。'],
    ['费用上限为多少元', '费用上限为 500 元', '的说法有误。'],
    ['费用上限为多少元', '有人误称', '费用上限为 500 元。'],
  ] as const) {
    expect.soft(locates(planSearch(query), passage(before + gap + after))).toBe(false)
  }
})

it.each(['。\n', '；\r\n', '\n\n', '\n  \r\n', '\n## 明细\n'])(
  '明确分界 %j 两侧的独立条款可以分别核验',
  (boundary) => {
    const intro = '另一事项尚未许可' + boundary
    expect(locates(planSearch('允许 ID-A001 报销'), passage(intro + '允许 ID-A001 报销。'))).toBe(
      true,
    )
    expect(locates(planSearch('费用上限为多少元'), passage(intro + '费用上限为 500 元。'))).toBe(
      true,
    )
    expect(reviewRelation(terms, passage(intro + rule + '。'))).toBe('supports')
  },
)

it('列表、标题与编号定位保留独立记录，不能把换行两侧的半个编号拼接', () => {
  expect(locates(planSearch('费用上限为多少元'), passage('- 资料说明\n- 费用上限为 500 元'))).toBe(
    true,
  )
  expect(locates(planSearch('允许报销'), passage('# 制度\n允许报销。'))).toBe(true)
  expect(locates(planSearch('ID-A001'), passage('不\n允许 ID-A001 报销。'))).toBe(true)
  expect(locates(planSearch('ID-A001'), passage('不允许 ID-\nA001 报销。'))).toBe(false)
  expect(reviewRelation(terms, passage('- 其他字段\n- ' + rule + '。'))).toBe('supports')
})

it.each([
  '以下说法有误\n' + rule + '。',
  rule + '\n的说法有误。',
  rule + '\r\n吗？',
  '尚待确认\n' + rule + '。',
  '出库方式的字典类型编码为\ndispatch_mode。',
  '运输方式的字典类型编码为 dispatch_mode\n出库方式由后勤维护。',
  '出库方式的字典类型编码为 other_code\n的说法有误。',
])('跨行关联不把存疑陈述判成支持或反例 %s', (content) => {
  expect(reviewRelation(terms, passage(content))).toBe('unrelated')
})

it('独立的肯定与否定仍能揭示冲突，邻行疑问无法推翻明确原文', () => {
  const denial = '出库方式已不再使用 dispatch_mode。'
  expect(reviewRelation(terms, passage(rule + '。\n' + denial))).toBe('conflict')
  expect(reviewRelation(terms, passage(denial + '\n' + rule + '\n吗？'))).toBe('refutes')
  expect(
    reviewRelation(terms, passage(rule + '。\n出库方式的字典类型编码为 other_code\n吗？')),
  ).toBe('supports')
})
