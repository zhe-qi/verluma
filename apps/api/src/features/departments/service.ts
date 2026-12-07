import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AiEnvService } from '#infra/ai-env'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { semanticMatch } from '#shared/ai-capabilities'
import {
  assertDataScopeAccess,
  toAuthzPrincipalSlice,
  type AuthenticatedUser,
} from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { createRowAccessCheck, resolveDataScope } from '#shared/scope-plan'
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
  findActiveUserByIdRepo,
  findDepartmentByIdRepo,
  findDepartmentForShareRepo,
  listDepartmentLevelRepo,
  listDepartmentsRepo,
  softDeleteDepartmentRepo,
  updateDepartmentRepo,
  semanticDepartmentsRepo,
} from './repo.ts'

/** 加载目标部门并统一完成 404 与行级数据范围校验 */
const loadAccessibleDepartment = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  departmentId: string,
  lock = false,
) {
  const dept = yield* findDepartmentByIdRepo(departmentId, lock)
  if (!dept) {
    return yield* appError('NOT_FOUND', { resource: '组织部门' })
  }
  yield* assertDataScopeAccess(user, {
    resourceLabel: '组织部门',
    departmentId: dept.department.id,
  })
  return dept
})

/** 校验部门负责人候选用户存在、启用且未软删除，并强制其归属部门落在操作者数据范围内 */
const assertLeaderUserExists = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  leaderUserId: string | null | undefined,
) {
  if (typeof leaderUserId !== 'string') {
    return
  }
  const found = yield* findActiveUserByIdRepo(leaderUserId)
  if (!found) {
    return yield* appError('NOT_FOUND', { resource: '部门负责人' })
  }
  yield* assertDataScopeAccess(actor, {
    resourceLabel: '部门负责人',
    departmentId: found.departmentId,
    ownerId: found.id,
  })
})

function createDepartmentListMapper(actor: AuthenticatedUser) {
  const canView = createRowAccessCheck(actor)
  return (entry: DepartmentWithLeader) => {
    const dto = toDepartment(entry)
    // 组织树可跨数据范围浏览，范围外的负责人信息仍不可见。
    return canView({ departmentId: dto.id })
      ? dto
      : { ...dto, leaderUserId: null, leaderUserName: null }
  }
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

export const createDepartment = Effect.fn('departments.create')(function* (
  input: CreateDepartmentInput,
) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* assertLeaderUserExists(user, input.leaderUserId)
      // 父部门校验必须在事务内加 `FOR SHARE` 行锁，与并发软删除父部门串行化，杜绝孤儿部门
      const parent = input.parentId ? yield* findDepartmentForShareRepo(input.parentId) : null
      if (input.parentId && !parent) {
        return yield* appError('NOT_FOUND', { resource: '上级部门' })
      }
      const parentDepartment = parent ?? null

      yield* match(evaluateDepartmentCreationScope(user, parentDepartment))
        .with({ kind: 'allow_root' }, () => Effect.void)
        .with({ kind: 'allow_child' }, ({ parentDepartmentId }) =>
          assertDataScopeAccess(user, {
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
      yield* db.onAfterCommit(authz.invalidatePolicyCache().pipe(Effect.ignore))
      return dto
    }),
  )
})

export const updateDepartment = Effect.fn('departments.update')(function* (
  input: UpdateDepartmentInput,
) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* loadAccessibleDepartment(user, input.id)
      yield* assertLeaderUserExists(user, input.leaderUserId)
      const updated = yield* updateDepartmentRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '组织部门' })
      }
      const dto = toDepartment(updated)
      yield* audit.record('department', {
        action: 'department:update',
        resourceId: dto.id,
        beforeSnapshot: toDepartment(before),
        afterSnapshot: dto,
      })
      yield* db.onAfterCommit(authz.invalidatePolicyCache().pipe(Effect.ignore))
      return dto
    }),
  )
})

export const removeDepartment = Effect.fn('departments.remove')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* loadAccessibleDepartment(user, id, true)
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
      yield* db.onAfterCommit(authz.invalidatePolicyCache().pipe(Effect.ignore))
      return { id, deleted: true as const }
    }),
  )
})

const semanticKeyword = z.string().trim().min(1).max(100)

export const resolveSemanticDepartmentForAi = Effect.fn('ai.resolveSemanticDepartment')(function* (
  keyword: string,
) {
  const parsed = semanticKeyword.safeParse(keyword)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
  }
  const term = parsed.data
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    ['user:read', 'department:read'],
  )
  if (!allowed.includes('department:read') && !allowed.includes('user:read')) {
    return { kind: 'not_found' } as const
  }
  const rows = yield* semanticDepartmentsRepo(
    term,
    resolveDataScope(actor),
    allowed.includes('department:read'),
  )
  const env = yield* Effect.serviceOption(AiEnvService)
  if (Option.isNone(env)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '缺少 AI 外发策略配置' })
  }
  const result = semanticMatch(
    rows,
    (row) => row.name === term || row.code === term,
    new Set(env.value.aiRedactFields),
  )
  return match(result)
    .with({ kind: 'resolved' }, ({ row }) => ({ kind: 'resolved', department: row }) as const)
    .with({ kind: 'not_found' }, { kind: 'ambiguous' }, (value) => value)
    .exhaustive()
})
