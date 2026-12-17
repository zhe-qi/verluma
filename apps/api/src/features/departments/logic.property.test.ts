import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { DataScopeTypeSchema } from '@verluma/contract'

import { buildChildAncestors, evaluateDepartmentCreationScope, toDepartment } from './logic.ts'

const DATA_SCOPES = DataScopeTypeSchema.options

const instantArbitrary = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const departmentRowArbitrary = fc.record({
  id: fc.uuid(),
  parentId: fc.option(fc.uuid(), { nil: null }),
  code: fc.string(),
  name: fc.string(),
  ancestors: fc.string(),
  sortOrder: fc.integer(),
  status: fc.constantFrom('active', 'disabled'),
  leaderUserId: fc.option(fc.uuid(), { nil: null }),
  createdAt: instantArbitrary,
  updatedAt: instantArbitrary,
})

describe('departments logic（property-based）', () => {
  it('buildChildAncestors 始终以父链 + 当前 ID 结尾，顶级部门固定为 /', async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.string(), (parentId, ancestors) => {
        expect(buildChildAncestors(null)).toBe('/')

        const childAncestors = buildChildAncestors({ id: parentId, ancestors })
        expect(childAncestors.endsWith(parentId)).toBe(true)
        expect(childAncestors).toBe(ancestors === '/' ? `/${parentId}` : `${ancestors}/${parentId}`)
      }),
    )
  })

  it('evaluateDepartmentCreationScope 对所有超管/数据范围/父节点组合穷尽正确', async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom(...DATA_SCOPES),
        fc.option(fc.uuid(), { nil: null }),
        fc.boolean(),
        (isSuperAdmin, dataScope, parentId, inSubtree) => {
          const parent = parentId === null ? null : { id: parentId }
          const canCreateChild =
            isSuperAdmin || dataScope === 'ALL' || (inSubtree && dataScope === 'DEPT_AND_CHILDREN')
          const expected =
            parent === null
              ? isSuperAdmin || dataScope === 'ALL'
                ? ({ kind: 'allow_root' } as const)
                : ({ kind: 'deny', resource: '顶级组织部门' } as const)
              : canCreateChild
                ? ({ kind: 'allow_child', parentDepartmentId: parent.id } as const)
                : ({ kind: 'deny', resource: '下级组织部门' } as const)

          expect(
            evaluateDepartmentCreationScope(
              {
                isSuperAdmin,
                dataScope,
                subtreeDepartmentIds: inSubtree && parent ? [parent.id] : [],
              },
              parent,
            ),
          ).toEqual(expected)
        },
      ),
    )
  })

  it('toDepartment 原样投影所有字段并合入负责人姓名，把 Temporal 实例转成 ISO 字符串', async () => {
    await fc.assert(
      fc.property(
        departmentRowArbitrary,
        fc.option(fc.string(), { nil: null }),
        (row, leaderUserName) => {
          expect(toDepartment({ department: row, leaderUserName })).toEqual({
            ...row,
            leaderUserName,
            createdAt: row.createdAt.toString(),
            updatedAt: row.updatedAt.toString(),
          })
        },
      ),
    )
  })
})
