import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  CursorPayloadSchema,
  MAX_CURSOR_LENGTH,
  buildCursorPage,
  buildOffsetPage,
  decodeCursor,
  encodeCursor,
} from './pagination.ts'

const cursorPayloadArbitrary = fc.record({
  sortByVal: fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.integer({ min: -1_000_000, max: 1_000_000 }),
    fc.boolean(),
    fc.constant(null),
  ),
  id: fc.uuid(),
})

describe('pagination（property-based）', () => {
  it('游标 Base64URL 编解码对任意合法载荷往返一致', async () => {
    await fc.assert(
      fc.property(cursorPayloadArbitrary, (payload) => {
        const token = encodeCursor(payload)
        expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
        expect(token.length).toBeLessThanOrEqual(512)
        expect(decodeCursor(token)).toEqual(payload)
      }),
    )
  })

  it('任意字符串或畸形 Base64URL 解码永不为抛错，非空结果必满足游标契约', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 200 }), fc.stringMatching(/^[A-Za-z0-9_-]{0,120}$/)),
        (input) => {
          const decoded = decodeCursor(input)
          expect(decoded === null || CursorPayloadSchema.safeParse(decoded).success).toBe(true)
        },
      ),
    )
  })

  it('超长载荷要么被编码拒绝，要么产出长度受限且可解码的游标', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 4_000 }), fc.uuid(), (sortByVal, id) => {
        const outcome = (() => {
          try {
            return { token: encodeCursor({ sortByVal, id }) }
          } catch (error) {
            return { error }
          }
        })()
        const rejected = 'error' in outcome

        // 编码失败必须是显式 RangeError；编码成功则长度受限且必定可解码，绝不产出不可解码 token
        expect(rejected ? outcome.error instanceof RangeError : true).toBe(true)
        expect(rejected ? true : outcome.token.length <= MAX_CURSOR_LENGTH).toBe(true)
        expect(rejected ? null : decodeCursor(outcome.token)).toEqual(
          rejected ? null : { sortByVal, id },
        )
      }),
    )
  })

  it('limit+1 行构建游标页：items / hasMore / nextCursor 与末条记录严格对应', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.uuid(), { maxLength: 20 }),
        fc.integer({ min: 1, max: 10 }),
        (ids, limit) => {
          const rows = ids.map((id, index) => ({ id, sortValue: `v-${index}` }))
          const page = buildCursorPage(rows, limit, (row) => ({
            sortByVal: row.sortValue,
            id: row.id,
          }))
          const expectedHasMore = rows.length > limit
          const expectedItems = rows.slice(0, Math.min(rows.length, limit))
          const expectedLastItem = expectedItems.at(-1)
          const expectedCursor =
            expectedHasMore && expectedLastItem
              ? { sortByVal: expectedLastItem.sortValue, id: expectedLastItem.id }
              : null

          expect(page.items).toEqual(expectedItems)
          expect(page.hasMore).toBe(expectedHasMore)
          expect(page.nextCursor === null ? null : decodeCursor(page.nextCursor)).toEqual(
            expectedCursor,
          )
        },
      ),
    )
  })

  it('Offset 分页元数据：totalPages 在 total=0 时为 0，否则严格为 ceil(total/pageSize)', async () => {
    await fc.assert(
      fc.property(
        fc.nat({ max: 1_000_000 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 1000 }),
        (total, pageSize, page) => {
          const result = buildOffsetPage({ items: [], total, page, pageSize })
          expect(result.pagination).toEqual({
            page,
            pageSize,
            total,
            totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
          })
        },
      ),
    )
  })
})
