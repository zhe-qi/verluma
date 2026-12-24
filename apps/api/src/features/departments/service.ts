import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService, withAuditActor } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import {
  assertDataScopeAccess,
  toAuthzPrincipalSlice,
  type AuthenticatedUser,
} from '#shared/data-scope'
import { appError } from '#shared/errors'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import {
  canAccessRow,
  createRowAccessCheck,
  resolveActionAuthority,
  resolveDataScope,
} from '#shared/scope-plan'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  type CreateDepartmentInput,
  type ListDepartmentLevelInput,
  type ListDepartmentsInput,
  type UpdateDepartmentInput,
} from '@verluma/contract'

import {
  buildChildAncestors,
  evaluateDepartmentCreationScope,
  toDepartment,
  type DepartmentWithLeader,
} from './logic.ts'
import {
  createDepartmentRepo,
  findDepartmentForShareRepo,
  findLeaderDepartmentIdRepo,
  listDepartmentLevelRepo,
  listDepartmentsRepo,
  lockDepartmentByIdRepo,
  lockDepartmentUsersRepo,
  softDeleteDepartmentRepo,
  updateDepartmentRepo,
  semanticDepartmentsRepo,
} from './repo.ts'

/** 加载目标部门并统一完成 404 与行级数据范围校验 */
const lockAccessibleDepartment = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  departmentId: string,
  candidateId?: string | null,
) {
  const dept = yield* lockDepartmentByIdRepo(departmentId, candidateId)
  if (!dept) {
    return yield* appError('NOT_FOUND', { resource: '组织部门' })
  }
  yield* assertDataScopeAccess(user, 'department:write', {
    resourceLabel: '组织部门',
    departmentId: dept.department.id,
  })
  return dept
})

/** 校验部门负责人候选用户存在、启用且未软删除，并强制其归属部门落在操作者数据范围内 */
const assertLeaderAccessible = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  candidateId: string | null,
  departmentId: string | null,
) {
  if (!candidateId) {
    return yield* appError('NOT_FOUND', { resource: '部门负责人' })
  }
  yield* assertDataScopeAccess(actor, 'department:write', {
    resourceLabel: '部门负责人',
    departmentId,
    ownerId: candidateId,
  })
})

/** 组织树可跨范围浏览。写入回执和列表都只按部门读取范围展示负责人。 */
function projectDepartment(dto: ReturnType<typeof toDepartment>, canViewLeader: boolean) {
  return canViewLeader ? dto : { ...dto, leaderUserId: null, leaderUserName: null }
}

function createDepartmentListMapper(actor: AuthenticatedUser) {
  const canView = createRowAccessCheck(actor, 'department:read')
  return (entry: DepartmentWithLeader) =>
    projectDepartment(toDepartment(entry), canView({ departmentId: entry.department.id }))
}

export const listDepartments = Effect.fn('departments.list')(function* (
  input: ListDepartmentsInput,
) {
  const actor = yield* CurrentActor
  const rows = yield* listDepartmentsRepo(input)
  const mapDepartment = createDepartmentListMapper(actor)
  if (input.limit !== undefined && rows.length > input.limit) {
    const items = rows.slice(0, input.limit).map(mapDepartment)
    const { ancestors, sortOrder, id } = items[items.length - 1]!
    return { items, nextCursor: { ancestors, sortOrder, id } }
  }
  return { items: rows.map(mapDepartment) }
})

export const listDepartmentLevel = Effect.fn('departments.listLevel')(function* (
  input: ListDepartmentLevelInput,
) {
  const actor = yield* CurrentActor
  const rows = yield* listDepartmentLevelRepo(input)
  const mapDepartment = createDepartmentListMapper(actor)
  return { items: rows.map((row) => ({ ...mapDepartment(row), hasChildren: row.hasChildren })) }
})

const withDepartmentWriter = Effect.fnUntraced(function* <A, E, R>(
  leaderUserId: string | null | undefined,
  write: (actor: AuthenticatedUser, candidateId: string | null) => Effect.Effect<A, E, R>,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const candidateId = yield* lockDepartmentUsersRepo(requestActor.id, leaderUserId)
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'department:write')
      // 审计从请求上下文读取姓名和部门，保留请求元数据并刷新主体。
      return yield* write(actor, candidateId).pipe(withAuditActor(actor))
    }),
  )
})

export const createDepartment = Effect.fn('departments.create')(function* (
  input: CreateDepartmentInput,
) {
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* withDepartmentWriter(input.leaderUserId, (user, candidateId) =>
    Effect.gen(function* () {
      if (input.leaderUserId) {
        const departmentId = candidateId ? yield* findLeaderDepartmentIdRepo(candidateId) : null
        yield* assertLeaderAccessible(user, candidateId, departmentId)
      }
      // 父部门校验必须在事务内加 `FOR SHARE` 行锁，与并发软删除父部门串行化，杜绝孤儿部门
      const parent = input.parentId ? yield* findDepartmentForShareRepo(input.parentId) : null
      if (input.parentId && !parent) {
        return yield* appError('NOT_FOUND', { resource: '上级部门' })
      }
      const parentDepartment = parent ?? null

      const authority = resolveActionAuthority(user, 'department:write')
      yield* match(
        evaluateDepartmentCreationScope(
          { isSuperAdmin: user.isSuperAdmin, ...authority },
          parentDepartment,
        ),
      )
        .with({ kind: 'allow_root' }, () => Effect.void)
        .with({ kind: 'allow_child' }, ({ parentDepartmentId }) =>
          assertDataScopeAccess(user, 'department:write', {
            resourceLabel: '上级组织部门',
            departmentId: parentDepartmentId,
          }),
        )
        .with({ kind: 'deny' }, ({ resource }) => appError('DATA_SCOPE_DENIED', { resource }))
        .exhaustive()

      const ancestors = buildChildAncestors(parentDepartment)
      if (ancestors.length > 1000) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '部门层级超过路径长度上限' })
      }
      const created = yield* createDepartmentRepo(input, ancestors, user.id)
      const dto = toDepartment(created)
      yield* audit.record('department', {
        action: 'department:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      // 部门树变更会影响 DEPT_AND_CHILDREN 用户的可见部门集合，事务提交后立即失效权限主体缓存
      // 忽略原因：部门变更已提交，缓存失效失败不能触发重复写入。
      yield* db.onAfterCommit(authz.invalidatePolicyCache().pipe(Effect.ignore))
      // 新部门尚不在写入前加载的子树列表内，只有包含其父级的闭合子树自动覆盖它。
      const read = resolveActionAuthority(user, 'department:read')
      return projectDepartment(
        dto,
        read.dataScope === 'ALL' || (parent !== null && read.subtree.has(parent.id)),
      )
    }),
  )
})

export const updateDepartment = Effect.fn('departments.update')(function* (
  input: UpdateDepartmentInput,
) {
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* withDepartmentWriter(input.leaderUserId, (user, candidateId) =>
    Effect.gen(function* () {
      // 先校验目标部门，避免向无权操作的主体暴露候选人是否存在。
      const before = yield* lockAccessibleDepartment(user, input.id, candidateId)
      if (input.leaderUserId) {
        yield* assertLeaderAccessible(user, candidateId, before.candidateDepartmentId)
      }
      const updated = yield* updateDepartmentRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '组织部门' })
      }
      const nextDto = toDepartment(updated)
      yield* audit.record('department', {
        action: 'department:update',
        resourceId: nextDto.id,
        beforeSnapshot: toDepartment(before),
        afterSnapshot: nextDto,
      })
      yield* db.onAfterCommit(authz.invalidatePolicyCache())
      return projectDepartment(
        nextDto,
        canAccessRow(user, 'department:read', { departmentId: nextDto.id }),
      )
    }),
  )
})

export const removeDepartment = Effect.fn('departments.remove')(function* (id: string) {
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* withDepartmentWriter(undefined, (user) =>
    Effect.gen(function* () {
      const before = yield* lockAccessibleDepartment(user, id)
      const result = yield* softDeleteDepartmentRepo(id, user.id)
      yield* match(result)
        .with({ status: 'deleted' }, () => Effect.void)
        .with({ status: 'has_children' }, () =>
          appError('DEPENDENCY_IN_USE', { resource: '组织部门', dependent: '子部门' }),
        )
        .with({ status: 'has_members' }, () =>
          appError('DEPENDENCY_IN_USE', { resource: '组织部门', dependent: '部门成员' }),
        )
        .with({ status: 'in_use_by_roles' }, () =>
          appError('DEPENDENCY_IN_USE', {
            resource: '组织部门',
            dependent: '角色自定义数据范围',
          }),
        )
        .exhaustive()

      yield* audit.record('department', {
        action: 'department:delete',
        resourceId: id,
        beforeSnapshot: toDepartment(before),
      })
      yield* db.onAfterCommit(authz.invalidatePolicyCache())
      return { id, deleted: true as const }
    }),
  )
})

export const findVisibleDepartmentCandidates = Effect.fn('departments.findVisibleCandidates')(
  function* (term: string) {
    const actor = yield* CurrentActor
    const authz = yield* AuthzService
    const allowed = yield* authz.evaluateAllowedActions(
      toAuthzPrincipalSlice(actor),
      GLOBAL_RESOURCE,
      ['user:read', 'department:read'],
    )
    if (!allowed.includes('department:read') && !allowed.includes('user:read')) {
      return []
    }
    return yield* semanticDepartmentsRepo(
      term,
      resolveDataScope(
        actor,
        allowed.includes('department:read') ? 'department:read' : 'user:read',
      ),
      allowed.includes('department:read'),
    )
  },
)
