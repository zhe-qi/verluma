import { expect, test } from 'vitest'

import { createTypstCompiler } from '@verluma/typst'

import { readPrintingTemplate } from '../templates/catalog.ts'
import { quotationCodes } from './codes.ts'
import { examples, regressions, sample, uppercaseCny } from './data.ts'

test('大写金额按整数分处理万位、跨位零、角和分', () => {
  expect(uppercaseCny(0)).toBe('人民币零元整')
  expect(uppercaseCny(1)).toBe('人民币零元壹分')
  expect(uppercaseCny(101)).toBe('人民币壹元零壹分')
  expect(uppercaseCny(100_000_000)).toBe('人民币壹佰万元整')
  expect(uppercaseCny(1_000_340)).toBe('人民币壹万零叁元肆角整')
  expect(uppercaseCny(9_999_999_999)).toBe('人民币玖仟玖佰玖拾玖万玖仟玖佰玖拾玖元玖角玖分')
  for (const invalid of [-1, 0.1, Number.NaN, 10_000_000_000]) {
    expect(() => uppercaseCny(invalid)).toThrow(RangeError)
  }
})

test('仓库联输入中不含单价、金额或大写，计价联按实发数量计算', () => {
  const warehouse = sample('issue').data
  expect(warehouse).not.toHaveProperty('total')
  expect(warehouse).not.toHaveProperty('upper')
  if (!('rows' in warehouse)) {
    throw new Error('缺少出库明细')
  }
  for (const row of warehouse.rows) {
    expect(row).not.toHaveProperty('price')
    expect(row).not.toHaveProperty('amount')
  }
  expect(sample('issue-priced').data).toMatchObject({ total: 4_558_392 })
})

test('报价按币种保留零位或三位小数', () => {
  expect(sample('quotation-yen').data).toMatchObject({ total: '1,000,340' })
  expect(sample('quotation-bhd').data).toMatchObject({ total: '1,000.340' })
})

test('改单号、折扣时码图、金额和大写均重新计算', () => {
  const base = sample('quotation')
  const changed = sample('quotation-changed')
  expect(base.data).toMatchObject({ total: '10,003.40', upper: '人民币壹万零叁元肆角整' })
  expect(changed.data).toMatchObject({
    total: '9,992.37',
    upper: '人民币玖仟玖佰玖拾贰元叁角柒分',
  })
  const codes = quotationCodes('QT-261221-08')
  expect(base).toMatchObject({ assets: codes })
  for (const [key, value] of Object.entries(codes)) {
    expect(changed).not.toMatchObject({ assets: { [key]: value } })
  }
  for (const invalid of ['', '报价', 'A/B', 'A'.repeat(18)]) {
    expect(() => quotationCodes(invalid)).toThrow(RangeError)
  }
})

test.each([...examples, ...regressions])('以真实 CLI 编译受信模板 %s', async (name) => {
  const { templateName, ...input } = sample(name)
  const compiler = createTypstCompiler()
  try {
    const pdf = await compiler.compile({
      template: await readPrintingTemplate(templateName),
      ...input,
    })
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.subarray(-12).toString()).toContain('%%EOF')
  } finally {
    await compiler.close()
  }
})
