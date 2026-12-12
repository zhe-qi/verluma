import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { NOTICE_STATUSES, NOTICE_TARGET_SCOPES, NOTICE_TYPES } from '@verluma/contract'

import {
  buildUnreadSummary,
  canUserViewNotice,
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

describe('notifications 纯函数核心（property-based）', () => {
  it('buildUnreadSummary 输出非负整数且总数恒等于两项之和', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        (personal, notice) => {
          const summary = buildUnreadSummary(personal, notice)
          expect(summary.personalUnreadCount).toBe(Math.max(0, Math.trunc(personal)))
          expect(summary.noticeUnreadCount).toBe(Math.max(0, Math.trunc(notice)))
          expect(summary.personalUnreadCount).toBeGreaterThanOrEqual(0)
          expect(summary.noticeUnreadCount).toBeGreaterThanOrEqual(0)
          expect(summary.totalUnreadCount).toBe(
            summary.personalUnreadCount + summary.noticeUnreadCount,
          )
          expect(Number.isInteger(summary.totalUnreadCount)).toBe(true)
        },
      ),
    )
  })

  it('extractNoticeVisibilityContext 对角色 ID 去重并保持首次出现顺序', () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.option(fc.uuid(), { nil: null }),
        fc.array(fc.constantFrom('role-a', 'role-b', 'role-c', 'role-d'), { maxLength: 12 }),
        (id, departmentId, roleIds) => {
          const ctx = extractNoticeVisibilityContext({
            id,
            departmentId,
            roles: roleIds.map((roleId) => ({ id: roleId, code: roleId, permissions: [] })),
          })
          expect(ctx).toEqual({
            userId: id,
            departmentId,
            roleIds: [...new Set(roleIds)],
          })
        },
      ),
    )
  })

  it('canUserViewNotice 仅在已发布且命中生效范围时可见', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NOTICE_STATUSES),
        fc.constantFrom(...NOTICE_TARGET_SCOPES),
        fc.array(fc.uuid(), { maxLength: 5 }),
        fc.array(fc.uuid(), { maxLength: 5 }),
        fc.option(fc.uuid(), { nil: null }),
        fc.array(fc.uuid(), { maxLength: 5 }),
        (status, targetScope, targetDepartmentIds, targetRoleIds, departmentId, roleIds) => {
          const notice = { status, targetScope, targetDepartmentIds, targetRoleIds }
          const ctx = { userId: 'user-1', departmentId, roleIds }
          const visible = canUserViewNotice(notice, ctx)

          const expected =
            status === 'published' &&
            (targetScope === 'all' ||
              (targetScope === 'departments' &&
                departmentId !== null &&
                targetDepartmentIds.includes(departmentId)) ||
              (targetScope === 'roles' && targetRoleIds.some((rid) => roleIds.includes(rid))))
          expect(visible).toBe(expected)
        },
      ),
    )
  })

  it('toUserNotification 白名单投影全部字段并把时间转 ISO 字符串', () => {
    fc.assert(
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
    )
  })

  it('toInboxNoticeItem 由 readAt 派生 isRead 并映射时间列', () => {
    fc.assert(
      fc.property(inboxNoticeRowArbitrary, (row) => {
        const item = toInboxNoticeItem(row)
        expect(item.id).toBe(row.id)
        expect(item.title).toBe(row.title)
        expect(item).not.toHaveProperty('content')
        expect(item.noticeType).toBe(row.noticeType)
        expect(item.isPinned).toBe(row.isPinned)
        expect(item.publisherName).toBe(row.publisherName)
        expect(item.isRead).toBe(row.readAt !== null)
        expect(item.readAt).toBe(row.readAt === null ? null : row.readAt.toString())
        expect(item.publishedAt).toBe(row.publishedAt === null ? null : row.publishedAt.toString())
      }),
    )
  })
})
