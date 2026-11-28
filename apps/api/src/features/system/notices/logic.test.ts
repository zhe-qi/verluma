import { describe, expect, it } from 'vitest'

import { NOTICE_STATUSES, NOTICE_TARGET_SCOPES, NOTICE_TYPES } from '@verluma/contract'

import {
  NOTICE_TRANSITIONS,
  canDeleteNotice,
  canEditNotice,
  evaluateNoticeTransition,
  isNoticeVisibleToUser,
  normalizeNoticeTargetIds,
  toNotice,
  type NoticeRow,
} from './logic.ts'

const instant = (iso: string) => Temporal.Instant.from(iso)

const baseRow = (overrides: Partial<NoticeRow> = {}): NoticeRow => ({
  id: '0193a1b2-c3d4-7000-8000-000000000001',
  createdAt: instant('2026-01-01T00:00:00Z'),
  updatedAt: instant('2026-01-02T00:00:00Z'),
  title: '系统维护通知',
  content: '今晚 22:00 起进行数据库维护。',
  noticeType: 'maintenance',
  status: 'draft',
  targetScope: 'all',
  targetDepartmentIds: [],
  targetRoleIds: [],
  isPinned: false,
  publishedAt: null,
  revokedAt: null,
  publisherId: null,
  publisherName: null,
  readCount: 0,
  ...overrides,
})

describe('notices logic（状态机）', () => {
  it('状态机真理表仅登记合法跃迁', () => {
    expect(NOTICE_TRANSITIONS).toEqual({
      draft: ['published'],
      published: ['revoked'],
      revoked: [],
    })
  })

  it('evaluateNoticeTransition 对全部 9 种组合给出正确判定', () => {
    for (const from of NOTICE_STATUSES) {
      for (const to of NOTICE_STATUSES) {
        const allowed = NOTICE_TRANSITIONS[from].includes(to)
        expect(evaluateNoticeTransition(from, to)).toEqual(
          allowed ? { kind: 'allowed' } : { kind: 'conflict', from, to },
        )
      }
    }
  })

  it('canEditNotice 仅对草稿放行', () => {
    expect(canEditNotice('draft')).toBe(true)
    expect(canEditNotice('published')).toBe(false)
    expect(canEditNotice('revoked')).toBe(false)
  })

  it('canDeleteNotice 对草稿与已撤回放行，对已发布拦截', () => {
    expect(canDeleteNotice('draft')).toBe(true)
    expect(canDeleteNotice('revoked')).toBe(true)
    expect(canDeleteNotice('published')).toBe(false)
  })
})

describe('notices logic（受众归一化）', () => {
  it('all 范围清空双列表', () => {
    expect(normalizeNoticeTargetIds('all', ['d1'], ['r1'])).toEqual({
      kind: 'ok',
      targetDepartmentIds: [],
      targetRoleIds: [],
    })
  })

  it('departments 范围去重部门并清空角色列表', () => {
    expect(normalizeNoticeTargetIds('departments', ['d1', 'd1', 'd2'], ['r1'])).toEqual({
      kind: 'ok',
      targetDepartmentIds: ['d1', 'd2'],
      targetRoleIds: [],
    })
  })

  it('departments 范围空部门列表返回 empty_departments', () => {
    expect(normalizeNoticeTargetIds('departments', [], ['r1'])).toEqual({
      kind: 'empty_departments',
    })
    expect(normalizeNoticeTargetIds('departments', undefined, ['r1'])).toEqual({
      kind: 'empty_departments',
    })
  })

  it('roles 范围去重角色并清空部门列表', () => {
    expect(normalizeNoticeTargetIds('roles', ['d1'], ['r2', 'r1', 'r2'])).toEqual({
      kind: 'ok',
      targetDepartmentIds: [],
      targetRoleIds: ['r2', 'r1'],
    })
  })

  it('roles 范围空角色列表返回 empty_roles', () => {
    expect(normalizeNoticeTargetIds('roles', ['d1'], [])).toEqual({ kind: 'empty_roles' })
    expect(normalizeNoticeTargetIds('roles', ['d1'], undefined)).toEqual({ kind: 'empty_roles' })
  })
})

describe('notices logic（可见性）', () => {
  const publishedNotice = (overrides: Partial<NoticeRow> = {}) =>
    baseRow({ status: 'published', ...overrides })

  it('非已发布公告对任何人均不可见', () => {
    for (const status of NOTICE_STATUSES.filter((value) => value !== 'published')) {
      expect(
        isNoticeVisibleToUser(baseRow({ status, targetScope: 'all' }), {
          departmentId: 'd1',
          roleIds: ['r1'],
        }),
      ).toBe(false)
    }
  })

  it('all 范围对全体可见', () => {
    expect(
      isNoticeVisibleToUser(publishedNotice({ targetScope: 'all' }), {
        departmentId: null,
        roleIds: [],
      }),
    ).toBe(true)
  })

  it('departments 范围命中用户部门才可见', () => {
    const notice = publishedNotice({
      targetScope: 'departments',
      targetDepartmentIds: ['d1', 'd2'],
    })
    expect(isNoticeVisibleToUser(notice, { departmentId: 'd2', roleIds: [] })).toBe(true)
    expect(isNoticeVisibleToUser(notice, { departmentId: 'd3', roleIds: [] })).toBe(false)
    expect(isNoticeVisibleToUser(notice, { departmentId: null, roleIds: [] })).toBe(false)
  })

  it('roles 范围命中任一角色即可见', () => {
    const notice = publishedNotice({ targetScope: 'roles', targetRoleIds: ['r1', 'r2'] })
    expect(isNoticeVisibleToUser(notice, { departmentId: null, roleIds: ['r9', 'r2'] })).toBe(true)
    expect(isNoticeVisibleToUser(notice, { departmentId: 'd1', roleIds: ['r9'] })).toBe(false)
  })
})

describe('notices logic（toNotice 映射）', () => {
  it('把时间字段转为 ISO 字符串并保留派生列', () => {
    const row = baseRow({
      publishedAt: instant('2026-01-03T00:00:00Z'),
      revokedAt: instant('2026-01-04T00:00:00Z'),
      publisherId: '0193a1b2-c3d4-7000-8000-0000000000aa',
      publisherName: '张三',
      readCount: 42,
    })
    expect(toNotice(row)).toEqual({
      id: row.id,
      createdAt: row.createdAt.toString(),
      updatedAt: row.updatedAt.toString(),
      title: row.title,
      content: row.content,
      noticeType: row.noticeType,
      status: row.status,
      targetScope: row.targetScope,
      targetDepartmentIds: row.targetDepartmentIds,
      targetRoleIds: row.targetRoleIds,
      isPinned: row.isPinned,
      publishedAt: row.publishedAt?.toString() ?? null,
      revokedAt: row.revokedAt?.toString() ?? null,
      publisherId: row.publisherId,
      publisherName: row.publisherName,
      readCount: row.readCount,
    })
  })

  it('仅输出契约字段，绝不泄漏数据库内部列', () => {
    const row = {
      ...baseRow(),
      createdBy: 'u1',
      updatedBy: 'u2',
      deletedAt: instant('2026-01-05T00:00:00Z'),
    }
    const dto = toNotice(row)
    expect(Object.keys(dto).sort()).toEqual(
      [
        'id',
        'createdAt',
        'updatedAt',
        'title',
        'content',
        'noticeType',
        'status',
        'targetScope',
        'targetDepartmentIds',
        'targetRoleIds',
        'isPinned',
        'publishedAt',
        'revokedAt',
        'publisherId',
        'publisherName',
        'readCount',
      ].sort(),
    )
    expect('createdBy' in dto).toBe(false)
    expect('updatedBy' in dto).toBe(false)
    expect('deletedAt' in dto).toBe(false)
  })

  it('枚举常量覆盖全部业务取值', () => {
    expect(NOTICE_TYPES).toHaveLength(3)
    expect(NOTICE_TARGET_SCOPES).toHaveLength(3)
  })
})
