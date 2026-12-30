import { Effect } from 'effect'

import { resolveDataScope } from '#shared/data-scope/plan'
import { CurrentActor } from '#shared/request-context'
import { buildOffsetPage } from '@verluma/contract'

import {
  type DepartmentPage,
  type MemberPage,
  listDepartmentMembersRepo,
  listDepartmentsWithDisabledMembersRepo,
} from './ai.repo.ts'

export const listDepartmentMembers = Effect.fn('departments.listMembers')(function* (
  input: MemberPage,
) {
  const scope = resolveDataScope(yield* CurrentActor, ['department:read', 'user:read'])
  const { rows, total } = yield* listDepartmentMembersRepo(input, scope)
  return buildOffsetPage({ items: rows, total, page: input.page, pageSize: input.pageSize })
})

export const listDepartmentsWithDisabledMembers = Effect.fn('departments.listWithDisabledMembers')(
  function* (input: DepartmentPage) {
    const scope = resolveDataScope(yield* CurrentActor, ['department:read', 'user:read'])
    const { rows, total } = yield* listDepartmentsWithDisabledMembersRepo(input, scope)
    return buildOffsetPage({ items: rows, total, page: input.page, pageSize: input.pageSize })
  },
)
