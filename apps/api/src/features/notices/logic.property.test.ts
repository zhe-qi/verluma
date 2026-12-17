import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  NOTICE_STATUSES,
  NOTICE_TARGET_SCOPES,
  NOTICE_TYPES,
  NoticeSchema,
} from '@verluma/contract'

import { normalizeNoticeTargetIds, toNotice, type NoticeRow } from './logic.ts'

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const nullableInstantArbitrary = fc.option(instantArbitrary, { nil: null })

const statusArbitrary = fc.constantFrom(...NOTICE_STATUSES)
const targetScopeArbitrary = fc.constantFrom(...NOTICE_TARGET_SCOPES)

const noticeRowArbitrary: fc.Arbitrary<NoticeRow> = fc.record({
  id: fc.uuid(),
  createdAt: instantArbitrary,
  updatedAt: instantArbitrary,
  title: fc.string(),
  content: fc.string(),
  noticeType: fc.constantFrom(...NOTICE_TYPES),
  status: statusArbitrary,
  targetScope: targetScopeArbitrary,
  targetDepartmentIds: fc.array(fc.uuid(), { maxLength: 8 }),
  targetRoleIds: fc.array(fc.uuid(), { maxLength: 8 }),
  isPinned: fc.boolean(),
  publishedAt: nullableInstantArbitrary,
  revokedAt: nullableInstantArbitrary,
  publisherId: fc.option(fc.uuid(), { nil: null }),
  publisherName: fc.option(fc.string(), { nil: null }),
  readCount: fc.nat(),
})

describe('notices logic（property-based）', () => {
  it('normalizeNoticeTargetIds 去重且按范围清空对侧列表', async () => {
    await fc.assert(
      fc.property(
        targetScopeArbitrary,
        fc.array(fc.uuid(), { maxLength: 10 }),
        fc.array(fc.uuid(), { maxLength: 10 }),
        (targetScope, departmentIds, roleIds) => {
          const result = normalizeNoticeTargetIds(targetScope, departmentIds, roleIds)
          const dedupedDepartments = [...new Set(departmentIds)]
          const dedupedRoles = [...new Set(roleIds)]

          const expected =
            targetScope === 'all'
              ? { kind: 'ok', targetDepartmentIds: [], targetRoleIds: [] }
              : targetScope === 'departments'
                ? dedupedDepartments.length === 0
                  ? { kind: 'empty_departments' }
                  : {
                      kind: 'ok',
                      targetDepartmentIds: dedupedDepartments,
                      targetRoleIds: [],
                    }
                : dedupedRoles.length === 0
                  ? { kind: 'empty_roles' }
                  : {
                      kind: 'ok',
                      targetDepartmentIds: [],
                      targetRoleIds: dedupedRoles,
                    }

          expect(result).toEqual(expected)
        },
      ),
    )
  })

  it('toNotice 只投影契约字段，时间转 ISO 且可空时间保留 null', async () => {
    await fc.assert(
      fc.property(noticeRowArbitrary, (row) => {
        const dto = toNotice(row)
        expect(Object.keys(dto).sort()).toEqual(Object.keys(NoticeSchema.shape).sort())
        expect(dto.createdAt).toBe(row.createdAt.toString())
        expect(dto.updatedAt).toBe(row.updatedAt.toString())
        expect(dto.publishedAt).toBe(row.publishedAt === null ? null : row.publishedAt.toString())
        expect(dto.revokedAt).toBe(row.revokedAt === null ? null : row.revokedAt.toString())
        expect(dto.publisherName).toBe(row.publisherName)
        expect(dto.readCount).toBe(row.readCount)
        expect('createdBy' in dto).toBe(false)
        expect('updatedBy' in dto).toBe(false)
        expect('deletedAt' in dto).toBe(false)
      }),
    )
  })
})
