import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import {
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  locationFor,
  type ContextAssessment,
} from '@verluma/contract'

import { fileSections } from '../../infra/context-engine/chunking.ts'
import { parseContextFile } from '../../infra/context-engine/parse.ts'
import { assembleAssessment } from './assembly.ts'
import { calculateRows, enumerateRows } from './statistics.ts'

const sum = { operation: 'sum', column: '金额', unit: '元', scale: 2 } as const
function table(
  id: string,
  documentKey: string,
  lines: string[],
): ContextAssessment['evidence'][number] {
  const text = lines.join('\n')
  return {
    id,
    item: {
      ref: 'row-' + id,
      documentKey,
      source: 'document',
      revision: 'v1',
      precision: 'exact',
      title: '汇总',
      text,
      reviewRequired: false,
      locations: [
        {
          kind: 'cells',
          label: '原表',
          range: { first: 1, last: lines.length, fromByte: 0, toByte: Buffer.byteLength(text) },
          source: {
            format: 'csv',
            reviewRequired: false,
            regions: lines.map((line, i) => ({
              kind: 'cells',
              role: 'table',
              sheet: 'CSV',
              firstLine: i + 1,
              lastLine: i + 1,
              startRow: i + 1,
              endRow: i + 1,
              startColumn: 1,
              endColumn: line.split(',').length,
            })),
          },
        },
      ],
    },
  }
}

it('拒绝任意列中的合计、汇总、脚注和公式，筛选不能隐藏它们', () => {
  for (const value of [
    '合计',
    '合计：',
    '小计',
    '合 计',
    '总计',
    'Total',
    'Subtotal',
    '注：含税',
    '注1：以千元计',
    '=1+1',
    '-2+3',
    '汇总',
    '以下为汇总',
  ]) {
    const mixed = table('E1', 'a', [
      '月份,类别,金额（元）',
      '1月,北区,10',
      '1月,南区,20',
      '1月,' + value + ',30',
    ])
    expect(calculateRows([mixed], sum)).toBeUndefined()
    expect(
      calculateRows([mixed], { ...sum, filter: { column: '类别', equals: '北区' } }),
    ).toBeUndefined()
  }
})
it('多文件可复用局部修订键。重叠父块只能计入同一原始行一次，有分歧或没有文档身份则停止', () => {
  const first = table('E1', 'a', ['区域,金额（元）', '北区,10'])
  const other = table('E2', 'b', ['区域,金额（元）', '北区,10'])
  const repeat = table('E3', 'a', ['区域,金额（元）', '北区,10'])
  expect(calculateRows([first, other, repeat], sum)).toMatchObject({ value: '20', denominator: 2 })
  expect(
    calculateRows([first, table('E4', 'a', ['区域,金额（元）', '北区,11'])], sum),
  ).toBeUndefined()
  delete other.item.documentKey
  expect(calculateRows([first, other], sum)).toBeUndefined()
})
it('只识别明确单位和量词。单位有倍数、缺失、歧义或转换需求时不猜测', () => {
  for (const [column, unit, valid] of [
    ['距离千米', '千米', true],
    ['净重（千克）', '千克', true],
    ['金额万元', '元', false],
    ['所需时间', '分钟', false],
    ['工作时数', '小时', false],
    ['净重公斤', '斤', false],
    ['采购件数', '件', true],
    ['液体毫升', '升', false],
    ['距离千米', '米', false],
    ['金额（百万美元）元', '元', false],
    ['金额（人民币）（美元）', '美元', false],
    ['金额(美元）', '美元', false],
    ['金额韩元', '元', false],
    ['金额澳门元', '元', false],
    ['金额（美元）', '美元', true],
  ] as const) {
    const data = table('E1', 'form', ['地点,' + column, '甲,12.345'])
    const result = calculateRows([data], { ...sum, column, unit })
    expect(result?.value).toBe(valid ? '12.34' : undefined)
  }
})
it('以明确的列统计记录数，非记录量词不得将重复明细误当成独立实物', () => {
  const named = table('E1', 'inventory', ['编号,区域', 'BA01,北区', 'BA02,西区'])
  const count = { operation: 'count', column: '编号', unit: '台', scale: 0 } as const
  expect(calculateRows([named], count)).toMatchObject({ value: '2', denominator: 2 })
  const same = table('E2', 'second', ['编号,区域', 'BA01,东区'])
  expect(calculateRows([named, same], count)).toBeUndefined()
  expect(calculateRows([named, same], { ...count, unit: '行' })).toMatchObject({
    denominator: 3,
    value: '3',
  })
  expect(calculateRows([named], { ...count, unit: '万元' })).toBeUndefined()
  for (const column of ['数量（台）', '库存件数', '金额（元）', '区域']) {
    const rows = table('E3', 'third', [column, '10', '40'])
    expect(calculateRows([rows], { ...count, column })).toBeUndefined()
    expect(calculateRows([rows], { ...count, column, unit: '行' })?.value).toBe('2')
  }
  const batches = table('E3', 'third', ['批次编号,数量（台）', 'A,10', 'B,40'])
  expect(calculateRows([batches], { ...count, column: '批次编号' })).toBeUndefined()
  // 型号可与实物编号长得一样，样本内互异也不能用来推断台数。
  const models = table('E4', 'model', ['设备型号', 'BA01', 'BA02'])
  expect(calculateRows([models], { ...count, column: '设备型号' })).toBeUndefined()
  expect(
    enumerateRows([models], { column: '设备型号', duplicates: 'distinct' })?.items,
  ).toHaveLength(2)
})

it('统计以核验完整的明确计算口径为准，模糊问法不另产生未满足的定位结论', () => {
  const time = '2026-12-20T00:00:00Z'
  const data = [table('E1', 'a', ['费用（元）', '10']), table('E2', 'b', ['费用（元）', '20'])]
  const packet = assembleAssessment(
    { version: 2, task: 'statistics', query: '费用总和', measure: { ...sum, column: '费用' } },
    { subject: 'employee', generation: 'test', validAt: time, knownAt: time },
    {
      runId: 'test',
      aspects: ['费用总和'],
      trace: [{ reason: 'inventory', added: 2, candidates: 2, elapsedMs: 1 }],
      candidates: 2,
      inventory: { visible: 2, processed: 2, complete: true },
      gaps: [],
      fallback: false,
    },
    data.map(({ item }) => ({ item, matches: [0], literal: [] })),
  )
  expect(packet).toMatchObject({
    status: 'evidence',
    blocked: false,
    calculation: { value: '30', denominator: 2 },
  })
  expect(packet.decisions).toEqual([
    {
      needId: 'calculation',
      state: 'supported',
      evidenceIds: ['E1', 'E2'],
      missing: [],
      blocked: false,
    },
  ])
})

const selection = { column: '编号', duplicates: 'distinct' } as const
const filter = { column: '区域', equals: '北区' }

it('统计列、筛选值和工作表名严格按原串往返，不裁剪相邻空格后另算一行', () => {
  const measure = { ...sum, column: ' 金额（元） ', filter: { column: '区域 ', equals: ' 北区' } }
  const parsed = ContextAssessmentInputSchema.shape.measure.unwrap().parse(measure)
  expect(parsed).toEqual(measure)
  const data = table('E1', 'a', ['区域 , 金额（元） ', ' 北区,10', '北区,40'])
  for (const region of data.item.locations[0]!.source!.regions) {
    if (region.kind === 'cells') {
      region.sheet = ' 原表 '
    }
  }
  const result = calculateRows([data], parsed)
  expect(result).toMatchObject({ value: '10', inputs: [{ sheet: ' 原表 ', row: 2, value: '10' }] })
  expect(ContextAssessmentSchema.shape.calculation.unwrap().parse(result)).toEqual(result)
})

it('单位、币种与列头冲突时不汇总，筛选排除的行也要核验', () => {
  for (const [column, value] of [
    ['单位', '万元'],
    ['计量单位', '美元'],
    ['币种', 'USD'],
    ['Currency', 'EUR'],
    ['金额单位', ''],
  ]) {
    const rows = table('E1', 'a', ['区域,金额（元）,' + column, '北区,10,元', '南区,20,' + value])
    expect(calculateRows([rows], sum)).toBeUndefined()
    expect(calculateRows([rows], { ...sum, filter })).toBeUndefined()
  }
  const single = table('E1', 'a', ['区域,金额（元）,单位', '北区,10,元'])
  expect(calculateRows([single], sum)?.value).toBe('10')
})

it('合法上界、进位、负数及平均数都用十进制字符串和银行家舍入', () => {
  for (const [raw, value] of [
    ['999999999999999999999999.999999999999', '1000000000000000000000000'],
    ['100000000000000000000000', '100000000000000000000000'],
    ['999999999999999999999999.999999985', '999999999999999999999999.99999998'],
    ['-0.000000005', '0'],
    ['-0.000000015', '-0.00000002'],
  ] as const) {
    const data = table('E1', 'a', ['金额（元）', raw])
    const result = calculateRows([data], { ...sum, scale: 8 })
    expect(result?.value).toBe(value)
    expect(ContextAssessmentSchema.shape.calculation.unwrap().safeParse(result).success).toBe(true)
  }
  const rows = table('E1', 'a', ['金额（元）', '-12.33', '-12.34'])
  expect(calculateRows([rows], { ...sum, operation: 'average' })?.value).toBe('-12.34')
})

it('单份表格的文档版本、格式、原文行号或字节范围变化时不能拼接统计', () => {
  const source = table('E1', 'a', ['金额（元）', '10'])
  for (const change of [
    'revision',
    'format',
    'bytes',
    'line',
    'kind',
    'region',
    'review',
  ] as const) {
    const other = table('E2', 'a', ['金额（元）', '10'])
    const loc = other.item.locations[0]!
    switch (change) {
      case 'revision':
        other.item.revision = 'v2'
        break
      case 'format':
        loc.source!.format = 'xlsx'
        break
      case 'bytes':
        loc.range!.fromByte++
        loc.range!.toByte++
        break
      case 'line':
        loc.range!.last++
        break
      case 'kind':
        loc.kind = 'text'
        break
      case 'region':
        loc.source!.regions[1]!.lastLine++
        break
      case 'review':
        loc.source!.reviewRequired = true
        break
    }
    expect(calculateRows([source, other], sum)).toBeUndefined()
  }
})

it('重复的长工作表名使明细超过 1 MiB 时不交付截断或超限的结果', () => {
  const data = table('E1', 'a', ['金额（元）', ...Array<string>(2000).fill('1')])
  const source = data.item.locations[0]!.source!
  source.format = 'xlsx'
  for (const r of source.regions) {
    if (r.kind === 'cells') {
      r.sheet = '表'.repeat(180)
    }
  }
  expect(calculateRows([data], sum)).toBeUndefined()
  expect(enumerateRows([data], { ...selection, column: '金额（元）' })).toBeUndefined()
})

it('区分逐行与原值去重，跨文档保留所有出处，分母按全部明细计算', () => {
  const data = [
    table('E1', 'a', ['编号,区域', '001,北区', '001,南区', '001,北区']),
    table('E2', 'b', ['区域,编号', '北区,001', '北区,01', '南区,02']),
    table('E3', 'a', ['编号,区域', '001,北区', '001,南区', '001,北区']),
  ]
  const group = enumerateRows(data, { ...selection, filter })
  expect(group).toEqual({
    ...selection,
    filter,
    denominator: 6,
    matched: 4,
    items: [
      {
        value: '001',
        locations: [
          { evidenceId: 'E1', sheet: 'CSV', row: 2, column: 1 },
          { evidenceId: 'E1', sheet: 'CSV', row: 4, column: 1 },
          { evidenceId: 'E2', sheet: 'CSV', row: 2, column: 2 },
        ],
      },
      { value: '01', locations: [{ evidenceId: 'E2', sheet: 'CSV', row: 3, column: 2 }] },
    ],
  })
  const rows = enumerateRows(data, { ...selection, filter, duplicates: 'rows' })
  expect(rows?.items.map((v) => v.value)).toEqual(['001', '001', '001', '01'])
  expect(rows?.items.flatMap((v) => v.locations)).toEqual(group?.items.flatMap((v) => v.locations))
})

it('完整的空表或零命中有明确分母，没有原件、无列或结构不可信则不能回答零项', () => {
  const empty = table('E1', 'a', ['编号,区域'])
  const single = table('E1', 'a', ['编号,区域', '001,南区'])
  expect(enumerateRows([empty], selection)).toEqual({
    ...selection,
    denominator: 0,
    matched: 0,
    items: [],
  })
  expect(enumerateRows([single], { ...selection, filter })).toEqual({
    ...selection,
    filter,
    denominator: 1,
    matched: 0,
    items: [],
  })
  expect(enumerateRows([], selection)).toBeUndefined()
  for (const lines of [
    ['代码,区域', '001,南区'],
    ['编号,部门', '001,南区'],
    ['编号,编号,区域', '001,002,南区'],
    ['编号,区域', '001,北区', ',南区'],
    ['编号,区域', '001,北区', '002,'],
    ['编号,区域', '001,北区', '编号,区域'],
    ['编号,区域', '001,北区', '002,"南区'],
    ['编号,区域', '001,北区', '002,南区,多余'],
    ['编号,区域', '001,北区', '002,本月合计（含税）'],
    ['编号,区域', '001,北区', '002,Grand Total (USD)'],
    ['编号,区域', '001,北区', '002,=B3'],
    ['编号,区域', '001,北区', '002,注：不计入范围'],
    ['编号,区域', '001,北区', '002,#N/A'],
  ]) {
    expect(
      enumerateRows([single, table('E2', 'b', lines)], { ...selection, filter }),
    ).toBeUndefined()
  }
})

it('按工作表独立核对表头和列号，拒绝合并、跨行、缺行及标题或脚注混入', () => {
  const data = table('E1', 'a', ['编号\t区域', '甲\t北区', '说明\t区域\t编号', '详情\t北区\t甲'])
  const source = data.item.locations[0]!.source!
  source.format = 'xlsx'
  for (const [i, r] of source.regions.entries()) {
    if (r.kind === 'cells') {
      r.sheet = i < 2 ? '一季度' : '二季度'
      r.startRow = r.endRow = (i % 2) + 1
      r.endColumn = i < 2 ? 2 : 3
    }
  }
  expect(enumerateRows([data], { ...selection, filter })).toMatchObject({
    denominator: 2,
    matched: 2,
    items: [
      {
        value: '甲',
        locations: [
          { evidenceId: 'E1', sheet: '一季度', row: 2, column: 1 },
          { evidenceId: 'E1', sheet: '二季度', row: 2, column: 3 },
        ],
      },
    ],
  })
  for (const change of [
    { endRow: 3 },
    { startRow: 3, endRow: 3 },
    { startColumn: 2 },
    { role: 'caption' },
    { role: 'footnote' },
    { reviewRequired: true },
  ]) {
    const copy = structuredClone(data)
    Object.assign(copy.item.locations[0]!.source!.regions[3]!, change)
    expect(enumerateRows([copy], selection)).toBeUndefined()
  }
  const merged = structuredClone(data)
  merged.item.text = merged.item.text.replace('详情', '')
  merged.item.locations[0]!.range!.toByte = Buffer.byteLength(merged.item.text)
  expect(enumerateRows([merged], selection)).toBeUndefined()
})

async function csvEvidence(text: string) {
  const { body, sourceMap } = await parseContextFile(
    'csv',
    Buffer.from(text),
    new AbortController().signal,
  )
  const units = [...new Set(fileSections('表格', body, sourceMap).map((p) => p.unit))]
  const bytes = Buffer.from(body)
  return units.map(({ anchor, exceptions }, i) => {
    const spans = [anchor, ...exceptions]
    const entry = table('E' + (i + 1), 'monthly', ['占位'])
    entry.item.text = spans
      .map((s) => bytes.toString('utf8', s.start_offset, s.end_offset))
      .join('\n')
    entry.item.locations = spans.map((s) => ({
      kind: 'cells',
      label: '明细',
      range: {
        first: s.start_line,
        last: s.end_line,
        fromByte: s.start_offset,
        toByte: s.end_offset,
      },
      source: locationFor(sourceMap, s.start_line, s.end_line),
    }))
    return entry
  })
}

it('原生 CSV 经真实解析和分片重组后，多行值、字节序标记、离散表头均可回溯，缺片拒绝', async () => {
  const rows = Array.from(
    { length: 180 },
    (_, i) => '"编号,' + i + '\r\n续",北区,1.25,' + '描述'.repeat(24),
  )
  const evidence = await csvEvidence(
    '\uFEFF编号,区域,金额（元）,说明\r\n' + rows.join('\r\n') + '\r\n',
  )
  expect(evidence.length).toBeGreaterThan(3)
  expect(evidence[1]!.item.locations).toHaveLength(2)
  const result = enumerateRows(evidence.toReversed(), { ...selection, filter })
  expect(result?.items.map((v) => v.value)).toEqual(rows.map((_, i) => '编号,' + i + '\r\n续'))
  expect(calculateRows(evidence, sum)).toMatchObject({ value: '225', denominator: 180 })
  evidence.splice(1, 1)
  expect(enumerateRows(evidence, selection)).toBeUndefined()
  expect(calculateRows(evidence, sum)).toBeUndefined()
})

it('原生重值含逗号、换行、引号与空格，筛选、去重、定位和统计在 JSON 传输后仍保持一致', async () => {
  const data = await csvEvidence(
    [
      '编号,区域,金额（元）',
      '" 001,""甲""\r\n乙 "," 北,区 ",3.20',
      '" 001,""甲""\r\n乙 "," 北,区 ",4.05',
      '" 001,""甲""\r\n乙 ","北,区",50.00',
    ].join('\r\n'),
  )
  const condition = { column: '区域', equals: ' 北,区 ' }
  const result = enumerateRows(data, { ...selection, filter: condition })
  expect(result).toMatchObject({
    denominator: 3,
    matched: 2,
    items: [
      {
        value: ' 001,"甲"\r\n乙 ',
        locations: [
          { row: 2, column: 1 },
          { row: 3, column: 1 },
        ],
      },
    ],
  })
  const calculation = calculateRows(data, { ...sum, filter: condition })
  expect(calculation).toMatchObject({ value: '7.25', denominator: 2, filter: condition })
  const schema = ContextAssessmentSchema.shape
  expect(schema.enumeration.unwrap().parse(JSON.parse(JSON.stringify(result)))).toEqual(result)
  expect(schema.calculation.unwrap().parse(JSON.parse(JSON.stringify(calculation)))).toEqual(
    calculation,
  )
})

it('契约拒绝无去重口径、非枚举任务、重复定位和错误命中数', () => {
  const read = { version: 2, task: 'enumerate', query: '清单', selection }
  expect(ContextAssessmentInputSchema.safeParse(read).success).toBe(true)
  expect(ContextAssessmentInputSchema.safeParse({ ...read, task: 'lookup' }).success).toBe(false)
  for (const invalid of [
    { column: '编号' },
    { ...selection, column: ' ' },
    { ...selection, filter: { column: '状态', equals: '' } },
  ]) {
    expect(ContextAssessmentInputSchema.safeParse({ ...read, selection: invalid }).success).toBe(
      false,
    )
  }
  const schema = ContextAssessmentSchema.shape.enumeration.unwrap()
  const result = enumerateRows([table('E1', 'first', ['编号', '001', '001'])], selection)!
  expect(schema.parse(result)).toEqual(result)
  const item = result.items[0]!
  for (const change of [
    { matched: 3 },
    { denominator: 1 },
    { denominator: 3 },
    { duplicates: 'rows' },
    { items: [{ ...item, locations: [item.locations[0], item.locations[0]] }] },
    { items: item.locations.map((loc) => ({ value: item.value, locations: [loc] })) },
  ]) {
    expect(schema.safeParse({ ...result, ...change }).success).toBe(false)
  }
})

it('任意重复组合下，逐行枚举有序保留原值，去重枚举的原始位置恰好构成命中行的分割', async () => {
  await fc.assert(
    fc.property(
      fc.array(
        fc.tuple(
          fc.constantFrom('001', '01', '甲', '甲 ', 'Ａ', 'A', 'a', ' A', '__proto__'),
          fc.boolean(),
        ),
        { maxLength: 32 },
      ),
      (raw) => {
        const data = [
          table('E1', 'p', [
            '编号,区域',
            ...raw.map(([id, hit]) => id + ',' + (hit ? '北区' : '南区')),
          ]),
        ]
        const all = enumerateRows(data, { ...selection, duplicates: 'rows', filter })
        const distinct = enumerateRows(data, { ...selection, filter })
        const expected = raw.flatMap(([value, hit], i) => (hit ? [{ value, row: i + 2 }] : []))
        expect(all?.denominator).toBe(raw.length)
        expect(distinct?.matched).toBe(expected.length)
        expect(all?.items.map((v) => v.value)).toEqual(expected.map((v) => v.value))
        expect(distinct?.items.map((v) => v.value)).toEqual([
          ...new Set(expected.map((v) => v.value)),
        ])
        const restored = distinct?.items.flatMap(({ value, locations }) =>
          locations.map(({ row }) => ({ value, row })),
        )
        expect(restored?.sort((a, b) => a.row - b.row)).toEqual(expected)
      },
    ),
    { seed: 78301, numRuns: 80 },
  )
})
