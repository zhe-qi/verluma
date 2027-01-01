import { expect, it } from 'vitest'

import {
  ContextFileInputSchema,
  ContextLocationSchema,
  ContextSourceMapSchema,
  locationFor,
} from './source.ts'

const id = '6ae3141a-513c-497d-a14f-1ede73d49391'
const input = { documentId: id, requestKey: id, title: ' 规范 ', format: 'txt', base64: 'YQ==' }
const page = {
  kind: 'page',
  firstLine: 1,
  lastLine: 2,
  page: 1,
  box: [0.1, 0, 0.9, 0.5],
  method: 'native',
}
const ocr = { ...page, firstLine: 3, lastLine: 3, page: 2, method: 'ocr', confidence: 0.99 }
const source = {
  version: 1,
  parserVersion: 'layout-v1',
  format: 'pdf',
  reviewRequired: false,
  regions: [page, ocr],
}

it('只接受规范的原件编码，限制按解码后字节计算，禁止携带路径和伪造的来源信息', () => {
  expect(ContextFileInputSchema.parse(input)).toEqual({ ...input, title: '规范' })
  for (const count of [1, 2, 3, 700 * 1024 - 1, 700 * 1024, 700 * 1024 + 1, 700 * 1024 + 2]) {
    const base64 = Buffer.alloc(count, 255).toString('base64')
    expect(ContextFileInputSchema.safeParse({ ...input, base64 }).success).toBe(count <= 700 * 1024)
  }
  for (const patch of [
    { title: '\0' },
    { title: '\uD800' },
    { path: '/file' },
    { sourceMap: source },
    { format: 'exe' },
    ...['', 'YQ', 'YQ=\n', 'YQ =', 'YR==', 'YWJ=', 'YW-=', 'Y==Q', '===='].map((base64) => ({
      base64,
    })),
  ]) {
    expect(ContextFileInputSchema.safeParse({ ...input, ...patch }).success).toBe(false)
  }
})

it('跨页定位仅投影相交范围，OCR 即使高置信也禁止省略人工复核', () => {
  const map = ContextSourceMapSchema.parse(source)
  expect(locationFor(null, 1, 2)).toBeUndefined()
  expect(locationFor(map, 2, 2)).toEqual({
    format: 'pdf',
    reviewRequired: false,
    regions: [{ ...page, firstLine: 2 }],
  })
  const loc = locationFor(map, 2, 3)!
  expect(loc.regions).toEqual([{ ...page, firstLine: 2 }, ocr])
  expect(loc.reviewRequired).toBe(true)
  expect(ContextLocationSchema.parse(loc)).toEqual(loc)
  expect(ContextLocationSchema.safeParse({ ...loc, reviewRequired: false }).success).toBe(false)
  expect(() => locationFor(map, 2, 4)).toThrow('引用超出解析正文')
  expect(() => locationFor(map, 2, 1)).toThrow('引用超出解析正文')
  expect(() => locationFor(map, 0, 1)).toThrow('引用超出解析正文')
})

it('拒绝空洞、重叠、错配类型、越界区域及原件泄漏字段', () => {
  for (const patch of [
    { regions: [] },
    { format: 'md' },
    { format: 'png' },
    { parserVersion: '../v1' },
    { regions: [page, page] },
    { regions: [ocr] },
    { regions: [page, { ...ocr, firstLine: 4, lastLine: 4 }] },
    ...[
      { box: [0, 0, 0, 1] },
      { box: [0, 0, 1.1, 1] },
      { confidence: 0.85 },
      { page: 0 },
      { depth: 1 },
      { source: '原件' },
      { method: 'ocr', confidence: -0.1 },
    ].map((row) => ({ regions: [{ ...page, ...row }] })),
  ]) {
    expect(ContextSourceMapSchema.safeParse({ ...source, ...patch }).success).toBe(false)
  }
})

it('单元格范围保留工作表名的原始空白，行列须单调', () => {
  const cells = {
    kind: 'cells',
    sheet: ' 物资 ',
    firstLine: 1,
    lastLine: 1,
    startRow: 4,
    endRow: 6,
    startColumn: 2,
    endColumn: 9,
  }
  const map = { ...source, format: 'xlsx', regions: [cells] }
  expect(ContextSourceMapSchema.parse(map).regions).toEqual([cells])
  expect(
    ContextSourceMapSchema.safeParse({ ...map, regions: [{ ...cells, endRow: 3 }] }).success,
  ).toBe(false)
})
