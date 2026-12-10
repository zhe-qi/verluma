import { P, match } from 'ts-pattern'

import { type Permission } from '@verluma/authz/actions'
import { type DataScopeType } from '@verluma/contract/enums'

import { type AuthenticatedUser } from './request-context.ts'

/**
 * 行级数据权限纯核心（Functional Core）：不依赖 `drizzle-orm` 与任何 ORM 列对象。
 * 把纯计划移出 `scope-sql.ts`，使所有 `service.ts` 导入 `resolveDataScope()` 时
 * 不再在依赖图上传递引入 `drizzle-orm`；SQL 适配器见 `scope-sql.ts` 的 `toScopeSql()`。
 */
export const DATA_SCOPE_RANK: Readonly<Record<DataScopeType, number>> = {
  SELF_ONLY: 1,
  DEPT_ONLY: 2,
  CUSTOM: 3,
  DEPT_AND_CHILDREN: 4,
  ALL: 5,
}

/** 未注册范围策略时，只有超管或持有显式 ALL 的角色可以读取全量。 */
export function resolveBaseScope(
  isSuperAdmin: boolean,
  roles: readonly { dataScope: DataScopeType }[],
): 'ALL' | 'SELF_ONLY' {
  return isSuperAdmin || roles.some((role) => role.dataScope === 'ALL') ? 'ALL' : 'SELF_ONLY'
}

/**
 * 行级数据权限「函数核心」的纯输入：不依赖 Effect、请求上下文与 ORM 列对象。
 * 由已认证主体派生所需最小切片，避免与 `AuthenticatedUser` 逐字段重抄导致漂移。
 */
export type DataScopePrincipal = Pick<
  AuthenticatedUser,
  'id' | 'isSuperAdmin' | 'dataScope' | 'departmentId' | 'visibleDepartmentIds'
>

/**
 * 纯数据计划：把「主体能看到哪些行」的决策与「怎么拼 SQL」彻底解耦。
 * 好处是四种数据范围分支可以脱离数据库穷举单测，壳层也无需再触碰 `@verluma/db/schema` 的列对象。
 */
export type DataScopePlan =
  | { readonly kind: 'ALL' }
  | {
      readonly kind: 'DEPT_SET'
      readonly departmentIds: readonly string[]
      readonly ownerId: string
    }
  | { readonly kind: 'DEPT'; readonly departmentId: string; readonly ownerId: string }
  | { readonly kind: 'SELF'; readonly ownerId: string }

/**
 * 解析主体的数据范围计划（纯函数，无 IO）。
 * `DEPT_ONLY` 缺少归属部门时退化为仅本人，与历史数据范围兜底行为逐条对齐。
 *
 * 未安装部门模块的工程不应构造出部门范围主体：`principal-loader` 用 `resolveBaseScope()`
 * 把回源结果收窄为 ALL / SELF_ONLY，缓存命中则由 `isDataScopeReachable()` 拦下部门族范围，
 * 角色写入侧也会拒绝部门范围。因此这里无需读取任何全局安装开关。
 */
export function resolveDataScope(principal: DataScopePrincipal): DataScopePlan {
  return match(principal)
    .with({ isSuperAdmin: true }, () => ({ kind: 'ALL' }) as const)
    .with({ dataScope: 'ALL' }, () => ({ kind: 'ALL' }) as const)
    .with({ dataScope: 'DEPT_AND_CHILDREN' }, ({ id, visibleDepartmentIds }) => ({
      kind: 'DEPT_SET' as const,
      departmentIds: [...visibleDepartmentIds],
      ownerId: id,
    }))
    .with({ dataScope: 'CUSTOM' }, ({ id, visibleDepartmentIds }) => ({
      kind: 'DEPT_SET' as const,
      departmentIds: [...visibleDepartmentIds],
      ownerId: id,
    }))
    .with(
      { dataScope: 'DEPT_ONLY', departmentId: P.string.minLength(1) },
      ({ id, departmentId }) => ({
        kind: 'DEPT' as const,
        departmentId,
        ownerId: id,
      }),
    )
    .with({ dataScope: 'DEPT_ONLY' }, ({ id }) => ({ kind: 'SELF' as const, ownerId: id }))
    .with({ dataScope: 'SELF_ONLY' }, ({ id }) => ({ kind: 'SELF' as const, ownerId: id }))
    .exhaustive()
}

/** 未安装部门模块时，部门族范围不可达：它们只能由部门模块的范围策略产出。 */
const DEPARTMENT_SCOPES: ReadonlySet<DataScopeType> = new Set([
  'DEPT_ONLY',
  'DEPT_AND_CHILDREN',
  'CUSTOM',
])

/**
 * 主体数据范围在当前安装结果下是否可达。
 *
 * 部门模块缺失时只有 ALL 与 SELF_ONLY 可由 `resolveBaseScope()` 派生，
 * 其余部门族范围只可能来自安装过该模块的旧部署（例如版本化 Redis 主体缓存）。
 * 这类主体必须按缓存未命中处理，由调用方回源 PostgreSQL 重新收窄，
 * 否则会拿历史 `visibleDepartmentIds` 扩大行级可见范围。
 */
export function isDataScopeReachable(
  principal: {
    dataScope: DataScopeType
    departmentId: string | null
    departmentName?: string | null
    visibleDepartmentIds: readonly string[]
    subtreeDepartmentIds?: readonly string[]
  },
  departmentScopeInstalled: boolean,
): boolean {
  return (
    departmentScopeInstalled ||
    (!DEPARTMENT_SCOPES.has(principal.dataScope) &&
      principal.departmentId === null &&
      principal.departmentName == null &&
      principal.visibleDepartmentIds.length === 0 &&
      !principal.subtreeDepartmentIds?.length)
  )
}

/** 单行判定输入：只关心归属列，不依赖具体业务表的其它字段 */
export interface RowScopeTarget {
  readonly ownerId?: string | null
  readonly departmentId?: string | null
}

/** 在遍历多行前解析一次范围，复用部门成员索引。 */
export function createRowAccessCheck(
  principal: DataScopePrincipal,
): (target: RowScopeTarget) => boolean {
  return match(resolveDataScope(principal))
    .returnType<(target: RowScopeTarget) => boolean>()
    .with({ kind: 'ALL' }, () => () => true)
    .with({ kind: 'DEPT_SET' }, ({ departmentIds, ownerId }) => {
      const visible = new Set(departmentIds)
      return (target) =>
        (Boolean(target.ownerId) && target.ownerId === ownerId) ||
        (typeof target.departmentId === 'string' &&
          target.departmentId.length > 0 &&
          visible.has(target.departmentId))
    })
    .with(
      { kind: 'DEPT' },
      ({ departmentId, ownerId }) =>
        (target) =>
          (Boolean(target.ownerId) && target.ownerId === ownerId) ||
          target.departmentId === departmentId,
    )
    .with(
      { kind: 'SELF' },
      ({ ownerId }) =>
        (target) =>
          Boolean(target.ownerId) && target.ownerId === ownerId,
    )
    .exhaustive()
}

export function canAccessRow(principal: DataScopePrincipal, target: RowScopeTarget): boolean {
  return createRowAccessCheck(principal)(target)
}

type AuthorityValues<T> = readonly T[] | ReadonlySet<T>

function asSet<T>(values?: AuthorityValues<T>): ReadonlySet<T> {
  return values && 'has' in values ? values : new Set(values)
}

export interface GrantActor {
  readonly isSuperAdmin: boolean
  readonly dataScope: DataScopeType
  readonly permissions: AuthorityValues<Permission>
  /** 主体当前全部可见部门集合（标准部门范围 ∪ CUSTOM 扁平部门，用于校验 CUSTOM 部门子集与 DEPT_ONLY 目标归属） */
  readonly visibleDepartmentIds?: AuthorityValues<string>
  /**
   * 主体仅由 `DEPT_AND_CHILDREN` 展开得到的**子树闭合**可见部门集合（严禁混入仅由 `CUSTOM` 带来的扁平部门）。
   * 安全不变量：只有落在该集合内的部门才满足“当前及未来新增子部门均始终被操作者自动覆盖”，
   * 允许作为 `DEPT_AND_CHILDREN` 角色授予目标用户或管理持有 `DEPT_AND_CHILDREN` 目标用户的归属部门。
   */
  readonly subtreeDepartmentIds?: AuthorityValues<string>
}

/** 把同一操作者反复使用的权限与两类部门范围分别建索引。 */
export function prepareGrantActor(actor: AuthenticatedUser) {
  return {
    id: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
    dataScope: actor.dataScope,
    permissions: new Set(actor.roles.flatMap((role) => role.permissions)),
    visibleDepartmentIds: new Set(actor.visibleDepartmentIds),
    subtreeDepartmentIds: actor.subtreeDepartmentIds && new Set(actor.subtreeDepartmentIds),
  }
}

export interface GrantTarget {
  readonly dataScope: DataScopeType
  readonly permissions: readonly Permission[]
  /** 目标角色在 `dataScope === 'CUSTOM'` 时绑定的自定义部门集合 */
  readonly customDepartmentIds?: readonly string[]
  /**
   * 面向具体目标用户授予/绑定角色（创建用户、分配用户角色、给角色添加成员、调动用户部门、校验现有角色成员）时
   * 传入目标用户的归属部门（`null` 表示无归属部门）；
   * 仅创建/编辑/删除尚未绑定具体用户的独立角色定义时省略（`undefined`）。
   */
  readonly targetDepartmentId?: string | null
}

export interface TargetUserAuthority {
  readonly id: string
  readonly isSuperAdmin: boolean
  /** 目标用户当前归属部门 ID（`null` 表示无归属部门）；当目标持有 `DEPT_AND_CHILDREN` 角色时用于校验子树闭合不变量 */
  readonly departmentId?: string | null
  /** 可选：目标用户实际展开的可见部门集合（提供时额外校验其必须完全包含在操作者可见部门集合内，形成双重兜底） */
  readonly visibleDepartmentIds?: readonly string[]
  readonly roles: ReadonlyArray<GrantTarget>
}

export type GrantCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

/**
 * 授权防提权守卫（纯函数）：非超管授予或编辑角色时，目标数据范围与权限点均不可超出操作者自身持有范围。
 *
 * 关键安全不变量（防 `DEPT_AND_CHILDREN + CUSTOM` 组合击穿）：
 * - 扁平 `CUSTOM` 授权的部门 `D_X` 不具备子树闭合性——即使 `D_X` 当前暂无子部门或其现有子部门恰也在 `CUSTOM` 列表内，
 *   未来在 `D_X` 下新增子部门 `D_X1` 时，持有 `DEPT_AND_CHILDREN` 的用户会自动获得 `D_X1` 而操作者没有；
 * - 因此向具体目标用户授予 `DEPT_AND_CHILDREN` 角色时，目标部门必须严格落在 `actor.subtreeDepartmentIds` 内（缺省即 fail-closed）。
 */
export function evaluateGrantAuthority(actor: GrantActor, target: GrantTarget): GrantCheckResult {
  if (actor.isSuperAdmin) {
    return { allowed: true }
  }

  if (actor.dataScope === 'ALL') {
    return checkPermissionSubset(actor, target)
  }

  const scopeCheck = match(target.dataScope)
    .with('ALL', (): GrantCheckResult => ({
      allowed: false,
      reason:
        actor.dataScope === 'CUSTOM'
          ? '禁止自定义数据范围账号授予更高范围的权限：目标范围 ALL'
          : `禁止授予超出当前账号数据范围（${actor.dataScope}）的权限：目标范围 ALL`,
    }))
    .with('DEPT_AND_CHILDREN', (): GrantCheckResult => {
      if (actor.dataScope !== 'DEPT_AND_CHILDREN') {
        return {
          allowed: false,
          reason:
            actor.dataScope === 'CUSTOM'
              ? '禁止自定义数据范围账号授予更高范围的权限：目标范围 DEPT_AND_CHILDREN'
              : `禁止授予超出当前账号数据范围（${actor.dataScope}）的权限：目标范围 DEPT_AND_CHILDREN`,
        }
      }
      // 显式传入空的子树闭合集合（如无有效归属部门）时，即使维护独立角色定义也按 fail-closed 拒绝
      if (
        actor.subtreeDepartmentIds !== undefined &&
        asSet(actor.subtreeDepartmentIds).size === 0
      ) {
        return {
          allowed: false,
          reason: '当前账号缺少有效的子树闭合可见部门，禁止授予或维护部门及子部门数据范围角色',
        }
      }
      if (target.targetDepartmentId !== undefined) {
        const subtreeVisible = asSet(actor.subtreeDepartmentIds)
        if (
          target.targetDepartmentId === null ||
          target.targetDepartmentId.length === 0 ||
          !subtreeVisible.has(target.targetDepartmentId)
        ) {
          return {
            allowed: false,
            reason: '禁止向非当前账号子树闭合可见部门的用户授予部门及子部门数据范围角色',
          }
        }
      }
      return { allowed: true }
    })
    .with('CUSTOM', (): GrantCheckResult => {
      // 授予 CUSTOM 时必须显式声明自定义部门，缺省或空集合一律 fail-closed，禁止隐式退化为仅本人
      if (target.customDepartmentIds === undefined || target.customDepartmentIds.length === 0) {
        return {
          allowed: false,
          reason: '授予自定义数据范围角色时必须明确其自定义部门范围',
        }
      }
      const visible = asSet(actor.visibleDepartmentIds)
      const exceeded = target.customDepartmentIds.filter((deptId) => !visible.has(deptId))
      if (exceeded.length > 0) {
        return {
          allowed: false,
          reason: '禁止授予超出当前账号可见范围的自定义部门',
        }
      }
      if (DATA_SCOPE_RANK[target.dataScope] > DATA_SCOPE_RANK[actor.dataScope]) {
        return {
          allowed: false,
          reason: `禁止授予超出当前账号数据范围（${actor.dataScope}）的权限：目标范围 ${target.dataScope}`,
        }
      }
      return { allowed: true }
    })
    .with('DEPT_ONLY', (): GrantCheckResult => {
      if (DATA_SCOPE_RANK[target.dataScope] > DATA_SCOPE_RANK[actor.dataScope]) {
        return {
          allowed: false,
          reason: `禁止授予超出当前账号数据范围（${actor.dataScope}）的权限：目标范围 ${target.dataScope}`,
        }
      }
      // 显式传入空可见部门集合（如归属部门为空或已软删）时，即使维护独立本部门角色也按 fail-closed 拒绝
      if (
        actor.visibleDepartmentIds !== undefined &&
        asSet(actor.visibleDepartmentIds).size === 0
      ) {
        return {
          allowed: false,
          reason: '当前账号缺少有效的可见部门，禁止授予或维护本部门数据范围角色',
        }
      }
      if (target.targetDepartmentId !== undefined) {
        const visible = asSet(actor.visibleDepartmentIds)
        if (
          target.targetDepartmentId === null ||
          target.targetDepartmentId.length === 0 ||
          !visible.has(target.targetDepartmentId)
        ) {
          return {
            allowed: false,
            reason: '禁止向当前账号不可见部门的用户授予本部门数据范围角色',
          }
        }
      }
      return { allowed: true }
    })
    .with('SELF_ONLY', (): GrantCheckResult => ({ allowed: true }))
    .exhaustive()

  if (!scopeCheck.allowed) {
    return scopeCheck
  }

  return checkPermissionSubset(actor, target)
}

/**
 * 权限点子集校验：非超管授予的角色权限点必须完全包含在操作者自身权限集合中。
 */
function checkPermissionSubset(actor: GrantActor, target: GrantTarget): GrantCheckResult {
  const owned = asSet<string>(actor.permissions)
  const exceeded = target.permissions.filter((perm) => !owned.has(perm))
  if (exceeded.length > 0) {
    return {
      allowed: false,
      reason: `禁止授予当前账号未持有的权限点：${exceeded.join(', ')}`,
    }
  }

  return { allowed: true }
}

/**
 * 双向防越级修改守卫（纯函数）：非超管编辑/启停/改密/调整角色/踢出会话前，
 * 禁止操作超级管理员，也禁止操作现有角色数据范围、可见部门子树或权限点超出自身的目标用户；
 * 操作自身不属于越级（自改角色/自删/自停用由业务壳层单独拦截）。
 *
 * 关键安全不变量（防 `DEPT_AND_CHILDREN + CUSTOM` 横向越级接管）：
 * - 当目标用户持有 `DEPT_AND_CHILDREN` 角色时，其归属部门必须严格落在 `actor.subtreeDepartmentIds` 内；
 *   即使目标部门 `D_X` 仅经由 `CUSTOM` 对操作者可见（且当前暂未挂子部门），目标用户对 `D_X` 仍具备子树展开权限，
 *   高于操作者对 `D_X` 的扁平可见权，严禁操作者通过改密/停用/踢会话横向接管目标账号。
 */
export function evaluateTargetUserAuthority(
  actor: GrantActor & { readonly id: string },
  target: TargetUserAuthority,
): GrantCheckResult {
  if (actor.isSuperAdmin || actor.id === target.id) {
    return { allowed: true }
  }

  if (target.isSuperAdmin) {
    return {
      allowed: false,
      reason: '非超级管理员禁止操作超级管理员账号',
    }
  }

  let highestTargetScope: DataScopeType = 'SELF_ONLY'
  const targetPermissions = new Set<string>()
  for (const role of target.roles) {
    if (DATA_SCOPE_RANK[role.dataScope] > DATA_SCOPE_RANK[highestTargetScope]) {
      highestTargetScope = role.dataScope
    }
    for (const perm of role.permissions) {
      targetPermissions.add(perm)
    }
  }

  if (actor.dataScope !== 'ALL') {
    const visible = asSet(actor.visibleDepartmentIds)
    const subtreeVisible = asSet(actor.subtreeDepartmentIds)

    // 若调用方已提供目标用户实际展开可见部门集合，其必须完全包含在操作者可见部门内（双重兜底）
    if (
      target.visibleDepartmentIds !== undefined &&
      target.visibleDepartmentIds.some((deptId) => !visible.has(deptId))
    ) {
      return {
        allowed: false,
        reason: '禁止操作可见部门范围超出当前账号的目标用户',
      }
    }

    for (const role of target.roles) {
      const roleCheck = match(role.dataScope)
        .with('ALL', (): GrantCheckResult => ({
          allowed: false,
          reason: `禁止操作数据范围（ALL）高于当前账号（${actor.dataScope}）的目标用户`,
        }))
        .with('DEPT_AND_CHILDREN', (): GrantCheckResult => {
          if (DATA_SCOPE_RANK.DEPT_AND_CHILDREN > DATA_SCOPE_RANK[actor.dataScope]) {
            return {
              allowed: false,
              reason: `禁止操作数据范围（DEPT_AND_CHILDREN）高于当前账号（${actor.dataScope}）的目标用户`,
            }
          }
          // 目标持有 DEPT_AND_CHILDREN 时，归属部门必须落在操作者子树闭合集合内；缺失部门或缺失子树集合一律 fail-closed
          if (
            typeof target.departmentId !== 'string' ||
            target.departmentId.length === 0 ||
            !subtreeVisible.has(target.departmentId)
          ) {
            return {
              allowed: false,
              reason:
                '禁止操作归属部门不在当前账号子树闭合可见范围内且持有部门及子部门角色的目标用户',
            }
          }
          return { allowed: true }
        })
        .with('CUSTOM', (): GrantCheckResult => {
          // 目标用户持有的 CUSTOM 角色必须全部落在操作者可见部门内，缺失或越界一律 fail-closed
          const customDepartmentIds = role.customDepartmentIds
          if (
            customDepartmentIds === undefined ||
            customDepartmentIds.length === 0 ||
            customDepartmentIds.some((deptId) => !visible.has(deptId))
          ) {
            return {
              allowed: false,
              reason: '禁止操作持有超出当前账号可见范围自定义部门角色的目标用户',
            }
          }
          if (DATA_SCOPE_RANK.CUSTOM > DATA_SCOPE_RANK[actor.dataScope]) {
            return {
              allowed: false,
              reason: `禁止操作数据范围（CUSTOM）高于当前账号（${actor.dataScope}）的目标用户`,
            }
          }
          return { allowed: true }
        })
        .with('DEPT_ONLY', (): GrantCheckResult => {
          if (DATA_SCOPE_RANK.DEPT_ONLY > DATA_SCOPE_RANK[actor.dataScope]) {
            return {
              allowed: false,
              reason: `禁止操作数据范围（DEPT_ONLY）高于当前账号（${actor.dataScope}）的目标用户`,
            }
          }
          if (
            typeof target.departmentId === 'string' &&
            target.departmentId.length > 0 &&
            actor.visibleDepartmentIds !== undefined &&
            !visible.has(target.departmentId)
          ) {
            return {
              allowed: false,
              reason: '禁止操作归属部门超出当前账号可见范围的目标用户',
            }
          }
          return { allowed: true }
        })
        .with('SELF_ONLY', (): GrantCheckResult => ({ allowed: true }))
        .exhaustive()

      if (!roleCheck.allowed) {
        return roleCheck
      }
    }
  }

  if (DATA_SCOPE_RANK[highestTargetScope] > DATA_SCOPE_RANK[actor.dataScope]) {
    return {
      allowed: false,
      reason: `禁止操作数据范围（${highestTargetScope}）高于当前账号（${actor.dataScope}）的目标用户`,
    }
  }

  const owned = asSet<string>(actor.permissions)
  const exceeded = [...targetPermissions].filter((perm) => !owned.has(perm))
  if (exceeded.length > 0) {
    return {
      allowed: false,
      reason: `禁止操作持有当前账号未具备权限点的目标用户：${exceeded.join(', ')}`,
    }
  }

  return { allowed: true }
}
