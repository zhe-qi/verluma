import { describe, expect, it } from 'vitest'

import {
  buildUnreadSummary,
  extractNoticeVisibilityContext,
  toInboxNoticeItem,
  toUserNotification,
} from './logic.ts'

const CREATED_AT = Temporal.Instant.from('2026-11-27T08:30:00Z')
const READ_AT = Temporal.Instant.from('2026-11-27T09:00:00Z')

const NOTIFICATION_ROW = {
  id: '0195b4e2-0000-7000-8000-000000000101',
  recipientId: '0195b4e2-0000-7000-8000-000000000001',
  category: 'system' as const,
  title: '系统维护通知',
  content: '今晚 22:00 进行例行维护',
  actionUrl: '/system/notices',
  meta: { noticeId: '0195b4e2-0000-7000-8000-000000000201' },
  readAt: READ_AT,
  createdAt: CREATED_AT,
}

describe('notifications 纯函数核心', () => {
  it('buildUnreadSummary 截断小数、钳制负数并正确相加总数', () => {
    expect(buildUnreadSummary(3, 4)).toEqual({
      personalUnreadCount: 3,
      noticeUnreadCount: 4,
      totalUnreadCount: 7,
    })
    expect(buildUnreadSummary(-5, 2.9)).toEqual({
      personalUnreadCount: 0,
      noticeUnreadCount: 2,
      totalUnreadCount: 2,
    })
    expect(buildUnreadSummary(0, 0)).toEqual({
      personalUnreadCount: 0,
      noticeUnreadCount: 0,
      totalUnreadCount: 0,
    })
  })

  it('extractNoticeVisibilityContext 对角色 ID 去重并保留首次出现顺序', () => {
    const ctx = extractNoticeVisibilityContext({
      id: 'user-1',
      departmentId: 'dept-1',
      roles: [
        { id: 'role-a', code: 'a', permissions: [] },
        { id: 'role-b', code: 'b', permissions: [] },
        { id: 'role-a', code: 'a', permissions: [] },
      ],
    })
    expect(ctx).toEqual({
      userId: 'user-1',
      departmentId: 'dept-1',
      roleIds: ['role-a', 'role-b'],
    })
  })

  it('extractNoticeVisibilityContext 保留未分配部门与空角色列表', () => {
    const ctx = extractNoticeVisibilityContext({
      id: 'user-2',
      departmentId: null,
      roles: [],
    })
    expect(ctx).toEqual({ userId: 'user-2', departmentId: null, roleIds: [] })
  })

  it('toUserNotification 投影白名单字段并把时间列转 ISO 字符串', () => {
    expect(toUserNotification(NOTIFICATION_ROW)).toEqual({
      id: NOTIFICATION_ROW.id,
      recipientId: NOTIFICATION_ROW.recipientId,
      category: 'system',
      title: NOTIFICATION_ROW.title,
      content: NOTIFICATION_ROW.content,
      actionUrl: NOTIFICATION_ROW.actionUrl,
      meta: NOTIFICATION_ROW.meta,
      readAt: READ_AT.toString(),
      createdAt: CREATED_AT.toString(),
    })
  })

  it('toUserNotification 保留空的可选字段', () => {
    expect(
      toUserNotification({ ...NOTIFICATION_ROW, readAt: null, actionUrl: null, meta: null }),
    ).toMatchObject({ readAt: null, actionUrl: null, meta: null })
  })

  it('toInboxNoticeItem 由 readAt 派生 isRead 并映射时间列', () => {
    const row = {
      id: '0195b4e2-0000-7000-8000-000000000201',
      title: '安全公告',
      content: '请及时修改弱口令',
      noticeType: 'security' as const,
      isPinned: true,
      publishedAt: CREATED_AT,
      publisherName: '安全管理员',
      readAt: READ_AT,
    }
    expect(toInboxNoticeItem(row)).toEqual({
      id: row.id,
      title: row.title,
      noticeType: 'security',
      isPinned: true,
      publishedAt: CREATED_AT.toString(),
      publisherName: '安全管理员',
      isRead: true,
      readAt: READ_AT.toString(),
    })
  })

  it('toInboxNoticeItem 对未读与未发布公告保留 null 并标记未读', () => {
    const item = toInboxNoticeItem({
      id: '0195b4e2-0000-7000-8000-000000000202',
      title: '维护公告',
      noticeType: 'maintenance',
      isPinned: false,
      publishedAt: null,
      publisherName: null,
      readAt: null,
    })
    expect(item.isRead).toBe(false)
    expect(item.publishedAt).toBeNull()
    expect(item.publisherName).toBeNull()
    expect(item.readAt).toBeNull()
  })
})
