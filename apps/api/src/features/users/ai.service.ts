import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import {
  assertCanManageTargetUser,
  assertDataScopeAccess,
  toAuthzPrincipalSlice,
} from '#shared/data-scope/access'
import { resolveDataScope, type DataScopePlan } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { GLOBAL_RESOURCE } from '@verluma/authz'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import { disabledUserIdsRepo, proposalUserRepo, visibleProposalUsersRepo } from './ai.repo.ts'
import {
  beginAccessSnapshot,
  findUserDetailsByIdsRepo,
  findUserScopeTargetByIdRepo,
  lockTargetUsersRepo,
} from './repo.ts'

const loadMenuTarget = Effect.fnUntraced(function* (id: string) {
  const actor = yield* CurrentActor
  yield* beginAccessSnapshot
  // 与行权限诊断一样，在目标所属的只读快照内同时复核查询人，保留请求开始时的范围上限。
  const current = yield* loadPrincipalFromDb(actor.id, true)
  if (
    !current ||
    current.isDisabled ||
    current.mustChangePassword ||
    (!current.twoFactorEnabled && requiresTwoFactor(current, yield* EnvService))
  ) {
    return yield* appError('FORBIDDEN', { action: 'user:read' })
  }
  const authz = yield* AuthzService
  for (const action of ['user:read', 'role:read'] as const) {
    yield* authz.authorize({
      principal: toAuthzPrincipalSlice(current),
      action,
      resource: GLOBAL_RESOURCE,
    })
  }
  const row = yield* findUserScopeTargetByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  for (const operator of [actor, current]) {
    for (const departmentId of row.departmentIds.length ? row.departmentIds : [null]) {
      yield* assertDataScopeAccess(operator, ['user:read', 'role:read'], {
        resourceLabel: '用户',
        departmentId,
        ownerId: id,
      })
    }
  }
  if (actor.id !== id && (!actor.isSuperAdmin || !current.isSuperAdmin)) {
    // 防越级包含停用但未删除的角色，实际访问判定仅加载当前生效的授权。
    const [detail] = yield* findUserDetailsByIdsRepo([id])
    if (!detail) {
      return yield* appError('NOT_FOUND', { resource: '用户' })
    }
    for (const operator of [actor, current]) {
      yield* assertCanManageTargetUser(
        operator,
        {
          id,
          departmentId: row.departmentId,
          isSuperAdmin: detail.user.isSuperAdmin,
          roles: detail.authorityRoles,
        },
        'user:read',
      )
    }
  }
  const target = id === current.id ? current : yield* loadPrincipalFromDb(id, true)
  if (!target) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  return target
})

export const diagnoseMenuAccess = Effect.fn('users.diagnoseMenuAccess')(function* (
  id: string,
  pathname: '/system/users' | '/system/roles',
) {
  const db = yield* DbService
  const target = yield* db.withTransaction(loadMenuTarget(id))
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(AiCapabilityRegistry))
  const page = registry?.getPage(pathname)
  if (page?.permission !== (pathname === '/system/users' ? 'user:read' : 'role:read')) {
    return { decision: 'unknown', reason: '无法核实该菜单的实际权限要求' }
  }
  const authz = yield* AuthzService
  const decision = yield* authz.evaluate({
    principal: toAuthzPrincipalSlice(target),
    action: page.permission,
    resource: GLOBAL_RESOURCE,
  })
  if (decision.errors.length) {
    return { decision: 'unknown', reason: '权限判定不可用' }
  }
  if (!decision.allowed) {
    return {
      decision: 'denied',
      reason: target.isDisabled ? '账号已停用' : '当前授权不允许访问该菜单',
    }
  }
  const env = yield* EnvService
  if (target.mustChangePassword || (!target.twoFactorEnabled && requiresTwoFactor(target, env))) {
    return { decision: 'denied', reason: '账号尚未完成登录前置要求' }
  }
  const rowScope = match(resolveDataScope(target, page.permission))
    .with({ kind: 'NONE' }, () => '无可见记录')
    .with({ kind: 'ALL' }, () => '全部用户')
    .with({ kind: 'SELF' }, () => (hasDepartmentScope ? '仅本人' : '仅本人，未安装部门模块'))
    .with({ kind: 'DEPT' }, () => '本人及本部门')
    .with({ kind: 'DEPT_SET' }, ({ departmentIds }) =>
      departmentIds.length ? '本人及授权部门' : '仅本人，暂无有效授权部门',
    )
    .exhaustive()
  return {
    decision: 'allowed',
    reason: '当前授权允许访问该菜单',
    ...(pathname === '/system/users' && { rowScope }),
    unverified: '实际登录会话、菜单显示和页面筛选条件',
  }
})

export const lockUserStatusForAiApproval = Effect.fnUntraced(function* (input: {
  id: string
  status: 'active' | 'disabled'
}) {
  const actor = yield* CurrentActor
  yield* lockTargetUsersRepo([actor.id, input.id], input.status === 'disabled')
})

export const getUserForAiProposal = Effect.fn('users.getUserForAiProposal')(function* (id: string) {
  const actor = yield* CurrentActor
  return yield* proposalUserRepo(id, resolveDataScope(actor, ['user:read', 'user:write']))
})

export const listVisibleUserIdsForAiAudit = Effect.fn('users.listVisibleUserIdsForAiAudit')(
  function* (ids: readonly string[], scope: DataScopePlan) {
    const rows = yield* visibleProposalUsersRepo(ids, scope)
    const visibleIds: ReadonlySet<string> = new Set(rows.map(({ id }) => id))
    return visibleIds
  },
)

export const disabledUserIdsForSelection = Effect.fn('users.disabledUserIdsForSelection')(
  function* (departmentId: string) {
    const actor = yield* CurrentActor
    const rows = yield* disabledUserIdsRepo(
      departmentId,
      resolveDataScope(actor, ['user:read', 'user:write']),
    )
    if (rows.length > 100 || rows.some((row) => row.protected || row.id === actor.id)) {
      return yield* appError('VALIDATION_ERROR', undefined, {
        message: '超过 100 人或包含不可选账号，请缩小范围',
      })
    }
    return rows.map((row) => row.id)
  },
)
