import { hash } from 'node:crypto'

import { afterAll, beforeAll, expect, it } from 'vitest'

import { calculateRows, enumerateRows } from '#shared/context-engine/statistics'
import { locationFor, type ContextAssessment } from '@verluma/contract'

import { csv } from '../csv-adapter.ts'
import { parseCsv } from '../csv-context.ts'
import type { CsvPool } from '../csv.ts'
import { fileSections } from './chunking.ts'
import { parseContextFile, type ContextParser } from './parse.ts'

let pool: Awaited<ReturnType<typeof csv.open>>
beforeAll(async () => {
  pool = await csv.open(1)
})
afterAll(async () => pool.close())

const parser: ContextParser = {
  formats: ['csv'],
  parse: (_format, bytes, signal) => pool.parse(bytes, signal),
}
const signal = new AbortController().signal

function upload(text: string) {
  return parseContextFile('csv', Buffer.from(text), signal, parser)
}

it('跨行表头和数据按物理行连续覆盖，保留 BOM、CRLF、空行和无终止符的末行', async () => {
  const text = '\uFEFF"编\r\n号",备注名称,单位\r\n001,"前""项\r\n续项",元\r\n\n002,,件'
  const { body, sourceMap, sourceSha256 } = await upload(text)
  expect(body).toBe(text)
  expect(sourceSha256).toBe(hash('sha256', text))
  expect(sourceMap).toMatchObject({
    parserVersion: 'rust-csv-v1',
    reviewRequired: false,
    regions: [
      { firstLine: 1, lastLine: 2, startRow: 1, endColumn: 3 },
      { firstLine: 3, lastLine: 4, startRow: 2, endColumn: 3 },
      { firstLine: 5, lastLine: 5, startRow: 3, endColumn: 1, reviewRequired: true },
      { firstLine: 6, lastLine: 6, startRow: 4, endColumn: 3 },
    ],
  })
  expect(locationFor(sourceMap, 1, 4)?.reviewRequired).toBe(false)
  expect(locationFor(sourceMap, 5, 5)?.reviewRequired).toBe(true)
})

it('单独 CR 等长转换后保留原件摘要并要求复核，末尾连续空行不会丢失', async () => {
  const text = '编号,说明\r001,"旧\r式"\r\r'
  const { body, sourceMap, sourceSha256 } = await upload(text)
  expect(body).toBe(text.replaceAll('\r', '\n'))
  expect(sourceSha256).toBe(hash('sha256', text))
  expect(sourceMap.reviewRequired).toBe(true)
  expect(sourceMap.regions).toMatchObject([
    { firstLine: 1, lastLine: 1 },
    { firstLine: 2, lastLine: 3 },
    { firstLine: 4, lastLine: 4 },
  ])
})

it('列名中的备注不误判，宽度不齐和带引号的脚注逐条标为复核', async () => {
  const { sourceMap } = await upload(
    '备注名称,额度（元）\n甲,500\n乙\n丙,200,多列\n"注：已扣减,未结算",',
  )
  expect(locationFor(sourceMap, 1, 2)?.reviewRequired).toBe(false)
  expect(locationFor(sourceMap, 3, 5)?.regions).toMatchObject([
    { endColumn: 1, reviewRequired: true },
    { endColumn: 3, reviewRequired: true },
    { role: 'footnote', startRow: 5, reviewRequired: true },
  ])
})

it('跨 Worker 输入块的超长记录按一个证据单元交付，检索片段可重组', async () => {
  const text = '甲,"' + '条款😀'.repeat(27_000) + '\n补充",1'
  const { body, sourceMap } = await upload(text)
  const parts = fileSections('说明', body, sourceMap)
  expect(parts.length).toBeGreaterThan(1)
  expect(new Set(parts.map((p) => p.unit)).size).toBe(1)
  expect(parts[0]!.unit.anchor.end_line).toBe(2)
  expect(parts.map((p) => p.chunk.content).join('')).toBe(text)
})

it.each([
  ['首行为空', () => Buffer.from('\n编号\n001')],
  ['重复表头', () => Buffer.from('编号,编号\n001,002')],
  ['未闭合引号', () => Buffer.from('编号\n001\n"未闭合')],
  ['非法编码', () => Buffer.from([255])],
  ['列数超限', () => Buffer.from(','.repeat(16_384))],
  ['记录超限', () => Buffer.from('编号\n' + 'a'.repeat(1_048_577))],
  ['物理行数超限', () => Buffer.from('编号\n"' + '\n'.repeat(500_000) + '"')],
] as const)('拒绝%s，不交付已读取的记录', async (_, sample) => {
  await expect(parseContextFile('csv', sample(), signal, parser)).rejects.toThrow('文件无法解析')
})

it('原件定位缺失、错行、字节错位或截断时不回退到其他解析器', async () => {
  const bytes = Buffer.from('A\nB')
  const valid = { firstLine: 1, lastLine: 1, fromByte: 0, toByte: 1 }
  await Promise.all(
    [undefined, { ...valid, lastLine: 2 }, { ...valid, fromByte: 1 }, valid].map(async (source) => {
      const incomplete: CsvPool = {
        ...pool,
        async *readCsv() {
          yield { kind: 'header', fields: ['A'], source }
        },
      }
      await expect(parseCsv(incomplete, bytes, signal)).rejects.toThrow(/CSV/u)
    }),
  )
})

it('预取消和读取表头后取消都不交付部分结果', async () => {
  const controller = new AbortController()
  const reason = new Error('停止接收')
  const interrupted: CsvPool = {
    ...pool,
    async *readCsv(input, options) {
      for await (const event of pool.readCsv(input, options)) {
        yield event
        controller.abort(reason)
      }
    },
  }
  const pending = parseContextFile('csv', Buffer.from('编号\n001'), controller.signal, {
    ...parser,
    parse: (_format, bytes, signal) => parseCsv(interrupted, bytes, signal),
  })
  await expect(pending).rejects.toBe(reason)
  await expect(parseCsv(pool, Buffer.from('编号'), controller.signal)).rejects.toBe(reason)
})

it('按原件字节回读离散表头和跨行明细，重组后统计分母不重不漏，缺片时拒算', async () => {
  const rows = Array.from(
    { length: 180 },
    (_, i) => '"编号,' + i + '\r\n续",1.25,' + '说明'.repeat(24),
  )
  const { body, sourceMap } = await upload('\uFEFF编号,金额（元）,描述\r\n' + rows.join('\r\n'))
  const bytes = Buffer.from(body)
  const parts = fileSections('表格', body, sourceMap)
  const units = [...new Set(parts.map((p) => p.unit))]
  expect(units.length).toBeGreaterThan(3)
  const evidence: ContextAssessment['evidence'] = units.map(({ anchor, exceptions }, i) => {
    const spans = [anchor, ...exceptions]
    return {
      id: 'E' + (i + 1),
      item: {
        ref: 'row-' + i,
        documentKey: 'monthly',
        source: 'document',
        revision: 'v1',
        precision: 'exact',
        title: '汇总',
        reviewRequired: false,
        text: spans.map((s) => bytes.toString('utf8', s.start_offset, s.end_offset)).join('\n'),
        locations: spans.map((s) => ({
          kind: 'cells',
          label: '明细',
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
  expect(evidence[1]!.item.locations).toHaveLength(2)
  const selection = { column: '编号', duplicates: 'rows' } as const
  const sum = { operation: 'sum', column: '金额', unit: '元', scale: 2 } as const
  expect(enumerateRows(evidence.toReversed(), selection)?.items.map((v) => v.value)).toEqual(
    rows.map((_, i) => '编号,' + i + '\r\n续'),
  )
  expect(calculateRows(evidence, sum)).toMatchObject({ value: '225', denominator: 180 })
  evidence.splice(1, 1)
  expect(calculateRows(evidence, sum)).toBeUndefined()
})

it('按实际 LF 定位多行 CSV，保留引号、空行、空列、前导零和单位', async () => {
  const body = '\uFEFF编号,说明,单位\r\n001,"前""项\r\n续项",元\r\n\n002,,件'
  const parsed = await parseContextFile('csv', Buffer.from(body), signal, parser)
  expect(parsed.body).toBe(body)
  expect(parsed.sourceMap.regions).toMatchObject([
    { firstLine: 1, lastLine: 1, startRow: 1, endColumn: 3 },
    { firstLine: 2, lastLine: 3, startRow: 2, endColumn: 3 },
    { firstLine: 4, lastLine: 4, startRow: 3, endColumn: 1 },
    { firstLine: 5, lastLine: 5, startRow: 4, endColumn: 3 },
  ])
  const old = '编号,说明\r001,旧式记录\r'
  const converted = await parseContextFile('csv', Buffer.from(old), signal, parser)
  expect(converted.sourceSha256).toBe(hash('sha256', old))
  expect(converted.body).toBe(old.replaceAll('\r', '\n'))
  expect(converted.sourceMap.regions).toHaveLength(2)
})

it('带引号的表格脚注也必须复核，列名中的备注字样不触发误判', async () => {
  const body = '备注名称,额度（元）\n甲,500\n"注：已扣减,未结算",'
  const parsed = await parseContextFile('csv', Buffer.from(body), signal, parser)
  expect(locationFor(parsed.sourceMap, 1, 2)?.reviewRequired).toBe(false)
  expect(locationFor(parsed.sourceMap, 3, 3)).toMatchObject({
    reviewRequired: true,
    regions: [{ role: 'footnote', startRow: 3 }],
  })
})

it('CSV 的 UTF-8 多字节和引号跨传输块时仍能定位', async () => {
  const body = '编号,内容\nA,"' + '中文'.repeat(22_000) + '\n末"\nB,尾\n'
  const result = await parseContextFile('csv', Buffer.from(body), signal, parser)
  expect(result.sourceMap.regions.at(-1)).toMatchObject({ firstLine: 4, startRow: 3, endColumn: 2 })
})
