import { m } from '@/paraglide/messages.js'

import type { DataScopeType } from '@verluma/contract'

/**
 * 数据权限范围枚举标签的唯一真理源：按 `DataScopeType` 一一映射，
 * 供角色配置与用户角色分配等页面复用，避免同一枚举在多个页面手抄漂移。
 */
export const DATA_SCOPE_LABELS: Record<DataScopeType, string> = {
  ALL: m.scope_all(),
  DEPT_AND_CHILDREN: m.scope_department_tree(),
  DEPT_ONLY: m.scope_department(),
  CUSTOM: m.scope_custom(),
  SELF_ONLY: m.scope_self(),
}
