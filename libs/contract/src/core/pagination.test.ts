import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
  DEFAULT_CURSOR_LIMIT,
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_CURSOR_LENGTH,
  MAX_CURSOR_LIMIT,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  buildCursorPage,
  buildOffsetPage,
  createCursorPageSchema,
  createCursorQuerySchema,
  createOffsetPageSchema,
  createOffsetQuerySchema,
  decodeCursor,
  encodeCursor,
  normalizeSearchKeyword,
} from './pagination.ts'

describe('pagination', () => {
  it('搜索词去掉首尾空白，空白和缺省都不触发过滤', () => {
    expect(normalizeSearchKeyword('  北 区  ')).toBe('北 区')
    expect(normalizeSearchKeyword('  ')).toBeUndefined()
    expect(normalizeSearchKeyword(undefined)).toBeUndefined()
  })

  it('保留自定义默认条数，显式请求优先，未指定排序字段时保持可选', () => {
    const offset = createOffsetQuerySchema(['id'], { pageSize: 7 })
    const cursor = createCursorQuerySchema(['id'], { limit: 9 })
    expect(offset.parse({})).toEqual({ page: 1, pageSize: 7, sortOrder: 'desc' })
    expect(cursor.parse({})).toEqual({ limit: 9, sortOrder: 'desc' })
    expect(offset.parse({ pageSize: 4 }).pageSize).toBe(4)
    expect(cursor.parse({ limit: 5 }).limit).toBe(5)
  })

  it('不传默认选项时仍校验页码、游标长度和排序白名单', () => {
    const offset = createOffsetQuerySchema(['id'])
    const cursor = createCursorQuerySchema(['id'])
    expect(offset.parse({ page: 2 }).pageSize).toBe(DEFAULT_PAGE_SIZE)
    expect(offset.safeParse({ page: MAX_PAGE + 1 }).success).toBe(false)
    expect(cursor.parse({ cursor: 'ab' }).limit).toBe(DEFAULT_CURSOR_LIMIT)
    expect(cursor.safeParse({ cursor: '' }).success).toBe(false)
    expect(cursor.safeParse({ cursor: 'x'.repeat(MAX_CURSOR_LENGTH + 1) }).success).toBe(false)
    for (const query of [offset, cursor]) {
      expect(query.parse({}).sortBy).toBeUndefined()
      expect(query.safeParse({ sortBy: 'other' }).success).toBe(false)
    }
  })

  it('显式设置的默认排序字段和方向都生效', () => {
    const defaults = { sortBy: 'name', sortOrder: 'asc' } as const
    expect(createOffsetQuerySchema(['id', 'name'], defaults).parse({})).toMatchObject(defaults)
    expect(createCursorQuerySchema(['id', 'name'], defaults).parse({})).toMatchObject(defaults)
  })

  it('分页查询和响应在导出的 JSON Schema 中保留字段说明', () => {
    for (const schema of [
      createOffsetQuerySchema(['id']),
      createCursorQuerySchema(['id']),
      createOffsetPageSchema(z.string()),
      createCursorPageSchema(z.string()),
    ]) {
      const { properties } = z.toJSONSchema(schema)
      for (const key of Object.keys(schema.shape)) {
        expect(properties?.[key], key).toMatchObject({ description: expect.stringMatching(/\S/) })
      }
    }
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity, 101])('构造分页契约时拒绝非法默认条数 %s', (size) => {
    expect(() => createOffsetQuerySchema(['id'], { pageSize: size })).toThrow(z.ZodError)
    expect(() => createCursorQuerySchema(['id'], { limit: size })).toThrow(z.ZodError)
  })

  describe('fixed offset pagination', () => {
    const querySchema = createOffsetQuerySchema(['createdAt', 'name'] as const, {
      sortBy: 'createdAt',
      sortOrder: 'desc',
    })

    it('applies defaults and validates sortBy whitelist and pageSize cap', () => {
      expect(querySchema.parse({})).toEqual({
        page: DEFAULT_PAGE,
        pageSize: DEFAULT_PAGE_SIZE,
        sortBy: 'createdAt',
        sortOrder: 'desc',
        keyword: undefined,
      })

      expect(
        querySchema.parse({
          page: 2,
          pageSize: MAX_PAGE_SIZE,
          sortBy: 'name',
          sortOrder: 'asc',
          keyword: '  hello  ',
        }),
      ).toEqual({
        page: 2,
        pageSize: 100,
        sortBy: 'name',
        sortOrder: 'asc',
        keyword: 'hello',
      })

      expect(querySchema.safeParse({ page: 0 }).success).toBe(false)
      expect(querySchema.safeParse({ page: MAX_PAGE }).success).toBe(true)
      expect(querySchema.safeParse({ page: MAX_PAGE + 1 }).success).toBe(false)
      expect(querySchema.safeParse({ page: Number.MAX_SAFE_INTEGER }).success).toBe(false)
      expect(querySchema.safeParse({ pageSize: MAX_PAGE_SIZE + 1 }).success).toBe(false)
      expect(querySchema.safeParse({ sortBy: 'dropped_column' }).success).toBe(false)
    })

    it('builds { items, pagination } offset response and validates against schema', () => {
      const pageSchema = createOffsetPageSchema(z.object({ id: z.string() }))

      const empty = buildOffsetPage({ items: [], total: 0, page: 1, pageSize: 20 })
      expect(pageSchema.parse(empty)).toEqual({
        items: [],
        pagination: {
          page: 1,
          pageSize: 20,
          total: 0,
          totalPages: 0,
        },
      })

      const page = buildOffsetPage({
        items: [{ id: '1' }, { id: '2' }],
        total: 45,
        page: 2,
        pageSize: 20,
      })
      expect(pageSchema.parse(page)).toEqual({
        items: [{ id: '1' }, { id: '2' }],
        pagination: {
          page: 2,
          pageSize: 20,
          total: 45,
          totalPages: 3,
        },
      })
    })
  })

  describe('cursor pagination with (sortByVal, id) tiebreaker', () => {
    const querySchema = createCursorQuerySchema(['createdAt', 'key'] as const, {
      sortBy: 'createdAt',
    })
    const sampleId1 = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b51'
    const sampleId2 = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b52'
    const sampleId3 = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b53'

    it('恰好 512 字符的游标可往返，合法 JSON 超长一字节也拒绝', () => {
      const empty = { sortByVal: '', id: sampleId1 }
      // 384 个 ASCII 字节编码为 512 个无填充的 Base64URL 字符。
      const payload = { ...empty, sortByVal: 'x'.repeat(384 - JSON.stringify(empty).length) }
      const token = encodeCursor(payload)
      expect(token).toHaveLength(MAX_CURSOR_LENGTH)
      expect(decodeCursor(token)).toEqual(payload)
      const oversized = { ...payload, sortByVal: payload.sortByVal + 'x' }
      expect(() => encodeCursor(oversized)).toThrow(/512/)
      const external = btoa(JSON.stringify(oversized))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '')
      expect(decodeCursor(external)).toBeNull()
      expect(querySchema.safeParse({ cursor: external }).success).toBe(false)
    })

    it('解码器拒绝夹带空白的游标，即使底层解码能忽略空白', () => {
      const token = encodeCursor({ sortByVal: 0, id: sampleId1 })
      expect(decodeCursor(token.slice(0, 4) + '    ' + token.slice(4))).toBeNull()
    })

    it('applies defaults and caps limit at 100', () => {
      expect(querySchema.parse({})).toEqual({
        cursor: undefined,
        limit: DEFAULT_CURSOR_LIMIT,
        sortBy: 'createdAt',
        sortOrder: 'desc',
        keyword: undefined,
      })

      expect(querySchema.safeParse({ limit: MAX_CURSOR_LIMIT }).success).toBe(true)
      expect(querySchema.safeParse({ limit: MAX_CURSOR_LIMIT + 1 }).success).toBe(false)
      expect(querySchema.safeParse({ limit: 0 }).success).toBe(false)
      expect(querySchema.safeParse({ sortBy: 'invalid' }).success).toBe(false)
    })

    it('round-trips cursor payloads across supported sort value types', () => {
      const payloads = [
        { sortByVal: '2026-11-25T14:30:00Z', id: sampleId1 },
        { sortByVal: '中文标题', id: sampleId1 },
        { sortByVal: 42, id: sampleId2 },
        { sortByVal: true, id: sampleId2 },
        { sortByVal: null, id: sampleId3 },
      ] as const

      for (const payload of payloads) {
        const token = encodeCursor(payload)
        expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
        expect(decodeCursor(token)).toEqual(payload)
      }
    })

    it('returns null for malformed or tampered cursors', () => {
      expect(decodeCursor('')).toBeNull()
      expect(decodeCursor('not!base64url')).toBeNull()
      expect(decodeCursor('a')).toBeNull()
      expect(decodeCursor(btoa('{"sortByVal":"x","id":"not-a-uuid"}'))).toBeNull()
      expect(decodeCursor('a'.repeat(MAX_CURSOR_LENGTH + 1))).toBeNull()
    })

    it('拒绝编码后超过 512 字符上限的载荷，保证任何成功编码的游标都能被解码', () => {
      expect(() => encodeCursor({ sortByVal: 'x'.repeat(4_096), id: sampleId1 })).toThrow(
        RangeError,
      )

      const token = encodeCursor({ sortByVal: '中文标题', id: sampleId1 })
      expect(token.length).toBeLessThanOrEqual(MAX_CURSOR_LENGTH)
      expect(decodeCursor(token)).toEqual({ sortByVal: '中文标题', id: sampleId1 })
    })

    it('builds cursor page from limit+1 rows using last item tiebreaker', () => {
      const pageSchema = createCursorPageSchema(z.object({ id: z.string(), createdAt: z.string() }))
      const rows = [
        { id: sampleId1, createdAt: '2026-11-25T10:00:00Z' },
        { id: sampleId2, createdAt: '2026-11-25T09:00:00Z' },
        { id: sampleId3, createdAt: '2026-11-25T08:00:00Z' },
      ]

      const firstPage = buildCursorPage(rows, 2, (item) => ({
        sortByVal: item.createdAt,
        id: item.id,
      }))
      const parsedFirst = pageSchema.parse(firstPage)
      expect(parsedFirst.items).toHaveLength(2)
      expect(parsedFirst.hasMore).toBe(true)
      expect(parsedFirst.nextCursor).not.toBeNull()
      expect(decodeCursor(parsedFirst.nextCursor ?? '')).toEqual({
        sortByVal: '2026-11-25T09:00:00Z',
        id: sampleId2,
      })

      const finalPage = buildCursorPage(rows.slice(0, 2), 2, (item) => ({
        sortByVal: item.createdAt,
        id: item.id,
      }))
      expect(pageSchema.parse(finalPage)).toEqual({
        items: rows.slice(0, 2),
        nextCursor: null,
        hasMore: false,
      })
    })
  })
})
