import { Effect } from 'effect'

import {
  assertCanManageTargetUser,
  assertDataScopeAccess,
  type AuthenticatedUser,
} from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { digest } from '#shared/proposal-digest'

import { findUserDetailsByIdsRepo, lockTargetUsersRepo } from './repo.ts'

export function lockDisableTargets(ids: readonly string[]) {
  return lockTargetUsersRepo(ids, true)
}

export const previewDisable = Effect.fnUntraced(function* (
  ids: string[],
  actors: AuthenticatedUser[],
) {
  const details = yield* findUserDetailsByIdsRepo(ids)
  if (details.length !== ids.length) {
    return yield* appError('NOT_FOUND', { resource: '受控操作' })
  }
  const rows = []
  for (const { user, authorityRoles } of details) {
    for (const actor of actors) {
      if (user.isSuperAdmin || actor.id === user.id) {
        return yield* appError('FORBIDDEN', { action: 'user:write' })
      }
      for (const departmentId of user.departmentIds.length ? user.departmentIds : [null]) {
        yield* assertDataScopeAccess(actor, ['user:read', 'user:write'], {
          resourceLabel: '用户',
          departmentId,
          ownerId: user.id,
        })
      }
      yield* assertCanManageTargetUser(actor, { ...user, roles: authorityRoles }, 'user:write')
    }
    rows.push({
      id: user.id,
      username: user.username,
      departmentId: user.departmentId,
      updatedAt: user.updatedAt.toString(),
      authorityVersion: digest({
        departmentIds: user.departmentIds,
        grants: authorityRoles,
      }),
    })
  }
  return {
    active: details.every((d) => d.user.status === 'active'),
    rows: rows.sort((a, b) => a.id.localeCompare(b.id)),
  }
})
