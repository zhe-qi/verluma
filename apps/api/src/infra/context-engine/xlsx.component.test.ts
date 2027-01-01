import { hash } from 'node:crypto'

import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'

import { calculateRows, enumerateRows } from '#shared/context-engine/statistics'
import { locationFor, type ContextAssessment } from '@verluma/contract'

import { parseWorkbook } from '../workbook-context.ts'
import { fileSections } from './chunking.ts'
import { parseContextFile } from './parse.ts'

const signal = new AbortController().signal
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
interface Sheet {
  name: string
  rows: string
  before?: string
  after?: string
  hidden?: boolean
}
// 直接固定 OOXML 原值，避免样本写入器替我们舍入金额、重算公式或清理合并区域。
function workbook(sheets: Sheet[], date1904 = false, extra: Record<string, Uint8Array> = {}) {
  const parts: Record<string, Uint8Array> = { ...extra }
  const names: string[] = [],
    targets: string[] = []
  for (const [i, sheet] of sheets.entries()) {
    const n = i + 1
    names.push(
      `<sheet name="${sheet.name}" sheetId="${n}" r:id="r${n}" state="${sheet.hidden ? 'veryHidden' : 'visible'}"/>`,
    )
    targets.push(
      `<Relationship Id="r${n}" Type="${rel}/worksheet" Target="/xl/worksheets/sheet${n}.xml"/>`,
    )
    parts[`xl/worksheets/sheet${n}.xml`] = strToU8(
      `<worksheet xmlns="${main}">${sheet.before ?? ''}<sheetData>${sheet.rows}</sheetData>${sheet.after ?? ''}</worksheet>`,
    )
  }
  parts['_rels/.rels'] = strToU8(
    `<Relationships xmlns="${relationships}"><Relationship Id="r1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  )
  parts['xl/workbook.xml'] = strToU8(
    `<workbook xmlns="${main}" xmlns:r="${rel}"><workbookPr date1904="${date1904}"/><sheets>${names.join('')}</sheets></workbook>`,
  )
  parts['xl/_rels/workbook.xml.rels'] = strToU8(
    `<Relationships xmlns="${relationships}">${targets.join('')}<Relationship Id="styles" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
  )
  parts['xl/styles.xml'] = strToU8(
    `<styleSheet xmlns="${main}"><numFmts count="4"><numFmt numFmtId="164" formatCode="0.0%"/><numFmt numFmtId="165" formatCode="; ; ;"/><numFmt numFmtId="166" formatCode="#,##0.00"/><numFmt numFmtId="167" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><cellXfs count="7">${[0, 164, 165, 166, 167, 14, 10].map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs></styleSheet>`,
  )
  parts['[Content_Types].xml'] = strToU8(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
  )
  return zipSync(parts)
}
function text(ref: string, value: string) {
  return `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
}
function upload(bytes: Uint8Array) {
  return parseContextFile('xlsx', bytes, signal, {
    formats: ['xlsx'],
    parse: (_, source, abort) => parseWorkbook(source, abort),
  })
}
const sum = { operation: 'sum', column: '金额', unit: '元', scale: 2 } as const
function evidence({
  body,
  sourceMap,
}: Awaited<ReturnType<typeof upload>>): ContextAssessment['evidence'] {
  const bytes = Buffer.from(body)
  const sections = fileSections('报表', body, sourceMap)
  expect(sections.map((s) => s.chunk.content).join('')).toBe(body)
  return [...new Set(sections.map((s) => s.unit))].map(({ anchor, exceptions }, i) => {
    const spans = [anchor, ...exceptions]
    return {
      id: 'E' + i,
      item: {
        ref: 'ref' + i,
        documentKey: 'book',
        source: 'document',
        revision: '1',
        precision: 'exact',
        title: '报表',
        reviewRequired: sourceMap.reviewRequired,
        text: spans.map((s) => bytes.toString('utf8', s.start_offset, s.end_offset)).join('\n'),
        locations: spans.map((s) => ({
          kind: 'cells',
          label: '原表',
          range: {
            first: s.start_line,
            last: s.end_line,
            fromByte: s.start_offset,
            toByte: s.end_offset,
          },
          source: locationFor(sourceMap, s.start_line, s.end_line),
        })),
      },
    }
  })
}

it('真实表名与跨行引号按原列回读，多表金额按原十进制半偶舍入且不重复计入表头', async () => {
  const header = `<row r="1">${text('A1', '编号')}${text('B1', '金额（元）')}</row>`
  const long = '00012345678901234567890'
  const bytes = workbook([
    {
      name: ' 东区 ',
      rows:
        header +
        `<row r="2">${text('A2', '甲"\t项\n续')}<c r="B2"><v>1234567890123456.005</v></c></row>`,
    },
    {
      name: '西区',
      rows: header + `<row r="2">${text('A2', long)}<c r="B2"><v>2.00</v></c></row>`,
    },
  ])
  const result = await upload(bytes)
  expect(result.sourceSha256).toBe(hash('sha256', bytes))
  expect(result.sourceMap).toMatchObject({
    parserVersion: 'go-excelize-v3',
    reviewRequired: false,
  })
  expect(result.body).toContain('"甲""\t项\n续"\t1234567890123456.005')
  expect(locationFor(result.sourceMap, 2, 3)?.regions).toMatchObject([
    {
      sheet: ' 东区 ',
      startRow: 2,
      endRow: 2,
      startColumn: 1,
      endColumn: 2,
      firstLine: 2,
      lastLine: 3,
    },
  ])
  const items = evidence(result).reverse()
  expect(calculateRows(items, sum)).toMatchObject({ denominator: 2, value: '1234567890123458' })
  expect(
    enumerateRows(items, { column: '编号', duplicates: 'rows' })?.items.map((i) => i.value),
  ).toEqual(['甲"\t项\n续', long])
})

it('隐藏表、默认零行高、隐藏行列、隐藏格式、错误、公式与数组缓存不进入正文，保留题注及脚注', async () => {
  const bytes = workbook([
    {
      name: '额度（元）',
      before: '<cols><col min="2" max="2" hidden="1"/></cols>',
      rows: `<row r="1">${text('A1', '标题')}${text('D1', '合并从属')}</row>
 <row r="2">${text('A2', '甲')}${text('B2', '隐藏列')}<c r="C2" s="1"><v>0.125</v></c><c r="D2" s="2"><v>666</v></c></row>
 <row r="3" hidden="true">${text('A3', '隐藏行')}</row>
 <row r="5">${text('A5', '乙')}<c r="C5"><f t="array" ref="C5:D5">SUM(A1:A2)</f><v>999</v></c><c r="D5"><v>888</v></c></row>
 <row r="6">${text('A6', '注：仅限本月')}<c r="C6" t="e"><v>#REF!</v></c><c r="D6"><f/><v>777</v></c></row>`,
      after: '<mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>',
    },
    { name: '隐藏表', hidden: true, rows: `<row>${text('A1', '密封')}</row>` },
    {
      name: '零高',
      before: '<sheetFormatPr zeroHeight="1"/>',
      rows: `<row>${text('A1', '空白')}</row>`,
    },
  ])
  const result = await upload(bytes)
  expect(result.body).toBe('标题\t\t\t\n甲\t\t12.5%\t\n乙\t\t\t\n注：仅限本月\t\t\t')
  expect(result.sourceMap.reviewRequired).toBe(true)
  expect(result.sourceMap.regions).toMatchObject([
    { role: 'caption', startRow: 1 },
    { startRow: 2, endColumn: 4 },
    { startRow: 5, reviewRequired: true },
    { startRow: 6, role: 'footnote', reviewRequired: true },
  ])
  expect(calculateRows(evidence(result), sum)).toBeUndefined()
})

it.each([
  [false, 45292, '2024-01-01'],
  [true, 1, '1904-01-02'],
] as const)(
  '日期系统 date1904=%s，保留百分比、长编号与高精度原值',
  async (date1904, days, expected) => {
    const rows = `<row><c s="4"><v>${days}.5</v></c><c s="5"><v>${days}</v></c><c s="6"><v>0.123456789012345</v></c><c><v>123456789012345678901</v></c><c><v>0.1234567890123456789012</v></c></row>`
    const result = await upload(workbook([{ name: '日期', rows }], date1904))
    expect(result.body).toBe(
      expected +
        'T12:00:00\t' +
        expected +
        'T00:00:00\t12.3456789012345%\t123456789012345678901\t0.1234567890123456789012',
    )
    expect(result.sourceMap.reviewRequired).toBe(false)
  },
)

it.each([
  ['复杂金额格式', '3', '2.05'],
  ['无效日期', '5', '60'],
  ['完全跳过的公式行', '0', '2.05'],
])('%s 阻断确定性统计', async (_, style, value) => {
  const rows =
    `<row>${text('A1', '金额（元）')}</row><row><c s="${style}"><v>${value}</v></c></row>` +
    (style === '0' ? '<row><c><f>1+2</f><v>3</v></c></row>' : '')
  const result = await upload(workbook([{ name: '额度', rows }]))
  expect(result.sourceMap.reviewRequired).toBe(true)
  expect(calculateRows(evidence(result), sum)).toBeUndefined()
})

const base = { name: '测试', rows: '<row><c><v>1</v></c></row>' }
it.each([
  ['空表', () => workbook([{ ...base, rows: '' }]), /没有可用正文/u],
  ['损坏文件', () => Buffer.from('损坏'), /FILE_INVALID/u],
  ['宏', () => workbook([base], false, { 'xl/vbaProject.bin': Buffer.of(1) }), /FILE_INVALID/u],
  [
    '隐藏表超限',
    () =>
      workbook([base, { name: '隐', hidden: true, rows: '<row r="800000"><c><v>1</v></c></row>' }]),
    /LIMIT_EXCEEDED/u,
  ],
  [
    '合并区域超限',
    () => workbook([{ ...base, after: '<mergeCells><mergeCell ref="A1:XFD100"/></mergeCells>' }]),
    /LIMIT_EXCEEDED/u,
  ],
  ['输入字节超限', () => new Uint8Array((16 << 20) + 1), /大小无效/u],
] as const)('拒绝%s', async (_, sample, reason) => {
  await expect(parseWorkbook(sample(), signal)).rejects.toThrow(reason)
})

it('真实共享字符串跨批读取，离散表头随证据回读，缺中间片时拒绝计算', async () => {
  const rows =
    '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>' +
    Array.from(
      { length: 550 },
      (_, i) => `<row>${text('A' + (i + 2), '项目编号' + i)}<c><v>1.25</v></c></row>`,
    ).join('')
  const bytes = workbook([{ name: '月报', rows }], false, {
    'xl/sharedStrings.xml': strToU8(
      `<sst xmlns="${main}"><si><t>编号</t></si><si><r><t>金额</t></r><r><t>（元）</t></r></si></sst>`,
    ),
  })
  const result = await upload(bytes)
  const items = evidence(result)
  expect(items.length).toBeGreaterThan(2)
  expect(items[1]?.item.locations).toHaveLength(2)
  expect(calculateRows(items, sum)).toMatchObject({ denominator: 550, value: '687.5' })
  items.splice(1, 1)
  expect(calculateRows(items, sum)).toBeUndefined()
})

it('已取消的请求不接收正文', async () => {
  const bytes = workbook([{ name: '合成', rows: '<row><c><v>1</v></c></row>' }])
  const reason = new Error('取消读取')
  await expect(parseWorkbook(bytes, AbortSignal.abort(reason))).rejects.toBe(reason)
})
