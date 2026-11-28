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
} from './pagination.ts'

describe('pagination', () => {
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
