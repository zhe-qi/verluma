import { match } from 'ts-pattern'

import { createRowMapper, type WithInstant } from '#shared/row-types'
import { DepartmentSchema, type DataScopeType, type Department } from '@verluma/contract'

/**
 * 计算新部门的物化路径（`ancestors`）：
 * - 顶级部门为 `"/"`；
 * - 子部门拼接父级路径与父级 ID（如 `"/rootId"` 或 `"/rootId/parentId"`）。
 */
export function buildChildAncestors(parent: Pick<Department, 'id' | 'ancestors'> | null): string {
  if (!parent) {
    return '/'
  }
  return parent.ancestors === '/' ? `/${parent.id}` : `${parent.ancestors}/${parent.id}`
}

/** 部门本体行（不含联表推导的 `leaderUserName`） */
type DepartmentRow = WithInstant<Omit<Department, 'leaderUserName'>, 'createdAt' | 'updatedAt'>

/** 部门行 + 联表推导的负责人姓名 */
export interface DepartmentWithLeader {
  readonly department: DepartmentRow
  readonly leaderUserName: string | null
}

const mapDepartmentBase = createRowMapper(DepartmentSchema.omit({ leaderUserName: true }), [
  'createdAt',
  'updatedAt',
])

/** 纯函数核心：部门行 + 负责人姓名 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export function toDepartment(entry: DepartmentWithLeader): Department {
  return {
    ...mapDepartmentBase(entry.department),
    leaderUserName: entry.leaderUserName,
  }
}

export type DepartmentCreationScopeDecision =
  | { readonly kind: 'allow_root' }
  | { readonly kind: 'allow_child'; readonly parentDepartmentId: string }
  | { readonly kind: 'deny'; readonly resource: '顶级组织部门' | '下级组织部门' }

/**
 * 纯函数核心：判定操作者是否具备创建顶级部门或下级部门的数据范围资格。
 * - 顶级部门仅超级管理员或 `ALL` 数据范围可建；
 * - 下级部门仅超级管理员、`ALL` 或 `DEPT_AND_CHILDREN` 可建（壳层仍需校验对上级部门的行级归属）。
 */
export function evaluateDepartmentCreationScope(
  actor: {
    readonly isSuperAdmin: boolean
    readonly dataScope: DataScopeType | 'NONE'
    readonly subtreeDepartmentIds?: readonly string[]
  },
  parent: Pick<Department, 'id'> | null,
): DepartmentCreationScopeDecision {
  if (!parent) {
    return actor.isSuperAdmin || actor.dataScope === 'ALL'
      ? { kind: 'allow_root' }
      : { kind: 'deny', resource: '顶级组织部门' }
  }
  if (actor.isSuperAdmin || actor.dataScope === 'ALL') {
    return { kind: 'allow_child', parentDepartmentId: parent.id }
  }
  return match(actor.dataScope)
    .with('DEPT_AND_CHILDREN', (): DepartmentCreationScopeDecision =>
      actor.subtreeDepartmentIds?.includes(parent.id)
        ? { kind: 'allow_child', parentDepartmentId: parent.id }
        : { kind: 'deny', resource: '下级组织部门' },
    )
    .with('NONE', 'DEPT_ONLY', 'SELF_ONLY', 'CUSTOM', () => ({
      kind: 'deny' as const,
      resource: '下级组织部门' as const,
    }))
    .exhaustive()
}
