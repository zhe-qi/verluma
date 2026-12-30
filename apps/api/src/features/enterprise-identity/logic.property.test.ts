import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { createMemberMapper, mapMember, type Mapping } from './logic.ts'

it('任职顺序不影响归属或扩大授权，缺少主部门和个人管理范围时不猜测', async () => {
  await fc.assert(
    fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 10 }), (ids) => {
      const externalId = ids[0]!
      const mapping: Mapping = {
        departments: ids.map((id) => ({ externalId: id, departmentId: id })),
        roots: ids,
        links: [],
        primaryOverrides: [],
        allowCreate: true,
        rules: [
          { id: 'scope', kind: 'role', externalRoleId: 'leader', externalId, roleId: externalId },
        ],
      }
      const member = {
        status: 'active' as const,
        subjectId: 'subject',
        departmentIds: ids,
        primaryId: externalId,
        leaderDepartmentIds: [],
        roles: [{ id: 'leader', departmentIds: [externalId] }],
      }
      const mapped = mapMember('connector', member, mapping)
      expect(mapped.grants).toHaveLength(1)
      expect(
        mapMember('connector', { ...member, departmentIds: ids.toReversed() }, mapping),
      ).toEqual(mapped)
      expect(mapMember('connector', { ...member, primaryId: null }, mapping)).toMatchObject({
        status: 'pending',
        grants: [],
      })
      expect(
        mapMember(
          'connector',
          { ...member, roles: [{ id: 'leader', departmentIds: null }] },
          mapping,
        ),
      ).toMatchObject({ unresolved: ['scope'], grants: [] })
    }),
  )
})

it('同批多部门成员按原规则顺序授权，重复任职不重复授权，主部门覆盖仅对本人有效', () => {
  const mapping: Mapping = {
    roots: ['a'],
    departments: [
      { externalId: 'a', departmentId: '2' },
      { externalId: 'b', departmentId: '1' },
    ],
    links: [],
    primaryOverrides: [{ subjectId: 'first', externalId: 'b' }],
    allowCreate: true,
    rules: [
      { id: 'a1', kind: 'member', externalId: 'a', roleId: 'r1' },
      { id: 'b1', kind: 'leader', externalId: 'b', roleId: 'r2' },
      { id: 'a2', kind: 'role', externalId: 'a', externalRoleId: 'x', roleId: 'r3' },
    ],
  }
  const member = {
    status: 'active' as const,
    subjectId: 'first',
    departmentIds: ['b', 'a', 'a'],
    primaryId: null,
    leaderDepartmentIds: ['b'],
    roles: [
      { id: 'x', departmentIds: null },
      { id: 'x', departmentIds: ['a'] },
    ],
  }
  const apply = createMemberMapper('c', mapping)
  expect(apply(member)).toMatchObject({
    primaryId: '1',
    grants: [
      { sourceId: 'c/a1', departmentId: '2' },
      { sourceId: 'c/b1', departmentId: '1' },
      { sourceId: 'c/a2', departmentId: '2' },
    ],
    unresolved: [],
  })
  expect(apply({ ...member, subjectId: 'second' })).toMatchObject({
    status: 'pending',
    grants: [],
  })
})
