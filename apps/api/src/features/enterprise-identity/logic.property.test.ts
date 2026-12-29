import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { mapMember, type Mapping } from './logic.ts'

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
