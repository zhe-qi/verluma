import { expect, test } from 'vitest'

import { ContextCatalogInputSchema, ContextCatalogSchema } from './management.ts'

test('目录搜索兼容旧请求，保留游标与字面关键词，允许空批次继续扫描', () => {
  const after = crypto.randomUUID()
  const collectionId = crypto.randomUUID()
  const input = { limit: 10, after, collectionId }
  expect(ContextCatalogInputSchema.parse(input)).toEqual(input)
  expect(ContextCatalogInputSchema.parse({ ...input, keyword: '  采购%_  ' })).toEqual({
    ...input,
    keyword: '采购%_',
  })
  const batch = { rows: [], formats: [], next: after }
  expect(ContextCatalogSchema.parse(batch)).toEqual(batch)
})

test.each([' ', 'x'.repeat(201), 'a\0b', '\ud800'])('拒绝非法目录关键词 %#', (keyword) => {
  expect(ContextCatalogInputSchema.safeParse({ limit: 10, keyword }).success).toBe(false)
})
