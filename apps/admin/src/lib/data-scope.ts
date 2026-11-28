import type { DataScopeType } from '@verluma/contract'

/**
 * 数据权限范围枚举标签的唯一真理源：按 `DataScopeType` 一一映射，
 * 供角色配置与用户角色分配等页面复用，避免同一枚举在多个页面手抄漂移。
 */
export const DATA_SCOPE_LABELS: Record<DataScopeType, string> = {
  ALL: '全部数据',
  DEPT_AND_CHILDREN: '本部门及下级部门',
  DEPT_ONLY: '仅本部门',
  CUSTOM: '自定义部门',
  SELF_ONLY: '仅本人',
}
