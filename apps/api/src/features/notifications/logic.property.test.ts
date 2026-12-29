import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { NOTICE_TYPES } from '@verluma/contract'

import {
  buildUnreadSummary,
  extractNoticeVisibilityContext,
  toInboxNoticeItem,
  toUserNotification,
} from './logic.ts'

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const notificationRowArbitrary = fc.record({
  id: fc.uuid(),
  recipientId: fc.uuid(),
  category: fc.constantFrom('system', 'export', 'import', 'security'),
  title: fc.string(),
  content: fc.string(),
  actionUrl: fc.option(fc.string(), { nil: null }),
  meta: fc.option(fc.dictionary(fc.string(), fc.string()), { nil: null }),
  readAt: fc.option(instantArbitrary, { nil: null }),
  createdAt: instantArbitrary,
})

const inboxNoticeRowArbitrary = fc.record({
  id: fc.uuid(),
  title: fc.string(),
  content: fc.string(),
  noticeType: fc.constantFrom(...NOTICE_TYPES),
  isPinned: fc.boolean(),
  publishedAt: fc.option(instantArbitrary, { nil: null }),
  publisherName: fc.option(fc.string(), { nil: null }),
  readAt: fc.option(instantArbitrary, { nil: null }),
})

const createdAt = Temporal.Instant.from('2026-11-27T08:30:00Z')
const readAt = createdAt.add({ minutes: 30 })
const message = {
  id: '0195b4e2-0000-7000-8000-000000000101',
  recipientId: '0195b4e2-0000-7000-8000-000000000001',
  category: 'system' as const,
  title: '系统维护通知',
  content: '今晚 22:00 进行例行维护',
  actionUrl: '/system/notices',
  meta: { noticeId: '0195b4e2-0000-7000-8000-000000000201' },
  createdAt,
  readAt,
}

describe('notifications 纯函数核心（property-based）', () => {
  it('buildUnreadSummary 输出非负整数且总数恒等于两项之和', async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        (personal, notice) => {
          const result = buildUnreadSummary(personal, notice)
          for (const [input, count] of [
            [personal, result.personalUnreadCount],
            [notice, result.noticeUnreadCount],
          ] as const) {
            expect(Number.isInteger(count)).toBe(true)
            const nonNegative = Math.max(0, input)
            expect(count).toBeLessThanOrEqual(nonNegative)
            expect(count + 1).toBeGreaterThan(nonNegative)
          }
          expect(result.totalUnreadCount).toBe(
            result.personalUnreadCount + result.noticeUnreadCount,
          )
        },
      ),
      {
        examples: [
          [3, 4],
          [-5, 2.9],
          [0, 0],
        ],
      },
    )
  })

  it('extractNoticeVisibilityContext 对角色 ID 去重并保持首次出现顺序', async () => {
    await fc.assert(
      fc.property(
        fc.uuid(),
        fc.uniqueArray(fc.uuid(), { maxLength: 5 }),
        fc.array(fc.constantFrom('role-a', 'role-b', 'role-c', 'role-d'), { maxLength: 12 }),
        (id, departmentIds, roleIds) => {
          const ctx = extractNoticeVisibilityContext({
            id,
            departmentIds,
            roles: roleIds.map((roleId) => ({
              id: roleId,
              code: roleId,
              permissions: [],
              dataScope: 'SELF_ONLY' as const,
              customDepartmentIds: [],
              scopeOverrides: [],
            })),
          })
          expect(ctx).toEqual({
            userId: id,
            departmentIds,
            roleIds: roleIds.filter((role, index) => roleIds.indexOf(role) === index),
          })
        },
      ),
      {
        examples: [
          ['user-1', ['dept-1'], ['role-a', 'role-b', 'role-a']],
          ['user-2', [], []],
        ],
      },
    )
  })

  it('toUserNotification 白名单投影全部字段并把时间转 ISO 字符串', async () => {
    await fc.assert(
      fc.property(notificationRowArbitrary, (row) => {
        expect(toUserNotification(row)).toEqual({
          id: row.id,
          recipientId: row.recipientId,
          category: row.category,
          title: row.title,
          content: row.content,
          actionUrl: row.actionUrl,
          meta: row.meta,
          readAt: row.readAt === null ? null : row.readAt.toString(),
          createdAt: row.createdAt.toString(),
        })
      }),
      { examples: [[message], [{ ...message, readAt: null, actionUrl: null, meta: null }]] },
    )
  })

  it('toInboxNoticeItem 由 readAt 派生 isRead 并映射时间列', async () => {
    const notice = {
      id: message.meta.noticeId,
      title: '安全公告',
      content: '请及时修改弱口令',
      noticeType: 'security' as const,
      isPinned: true,
      publishedAt: createdAt,
      publisherName: '安全管理员',
      readAt,
    }
    await fc.assert(
      fc.property(inboxNoticeRowArbitrary, (row) => {
        expect(toInboxNoticeItem(row)).toStrictEqual({
          id: row.id,
          title: row.title,
          noticeType: row.noticeType,
          isPinned: row.isPinned,
          publisherName: row.publisherName,
          isRead: row.readAt !== null,
          readAt: row.readAt?.toString() ?? null,
          publishedAt: row.publishedAt?.toString() ?? null,
        })
      }),
      {
        examples: [
          [notice],
          [{ ...notice, publishedAt: null, publisherName: null, readAt: null, isPinned: false }],
        ],
      },
    )
  })
})
