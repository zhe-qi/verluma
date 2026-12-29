import { createHash } from 'node:crypto'

import { Predicate } from 'effect'

import type { AuthenticatedUser } from './request-context.ts'

// jsonb 读取后的对象属性顺序与原始请求可能不同，数组顺序保留。
export function digest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        Predicate.isObject(item) && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((key) => [key, item[key]]),
            )
          : item,
      ),
    )
    .digest('hex')
}

// 对话、交接与提案使用同一身份快照。排序消除数据库返回顺序差异，不合并独立授权。
export function authorityDigest(user: AuthenticatedUser) {
  return digest({
    actorId: user.id,
    isSuperAdmin: user.isSuperAdmin,
    departmentId: user.departmentId,
    departmentIds: [...(user.departmentIds ?? [])].sort(),
    roles: user.roles
      .map((role) =>
        digest({
          id: role.id,
          code: role.code,
          departmentId: role.departmentId ?? null,
          source: role.source,
          sourceId: role.sourceId,
          subtreeDepartmentIds: [...(role.subtreeDepartmentIds ?? [])].sort(),
          permissions: [...role.permissions].sort(),
          dataScope: role.dataScope,
          customDepartmentIds: [...role.customDepartmentIds].sort(),
          scopeOverrides: role.scopeOverrides
            .map((entry) =>
              digest({ ...entry, customDepartmentIds: [...entry.customDepartmentIds].sort() }),
            )
            .sort(),
        }),
      )
      .sort(),
  })
}
