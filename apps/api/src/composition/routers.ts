import { implement, type AnyRouter } from '@orpc/server'

import { auditLogsAdminRouter } from '#features/audit-logs/index'
import { authAdminRouter, authClientRouter } from '#features/auth/index'
import { dashboardAdminRouter } from '#features/dashboard/index'
import { departmentsAdminRouter } from '#features/departments/index'
import { dictsAdminRouter, dictsClientRouter, dictsPublicRouter } from '#features/dicts/index'
import { exportsAdminRouter } from '#features/exports/index'
import { importsAdminRouter } from '#features/imports/index'
import { noticesAdminRouter } from '#features/notices/index'
import { notificationsAdminRouter } from '#features/notifications/index'
import { opsAdminRouter } from '#features/ops/index'
import { paramsAdminRouter, paramsClientRouter, paramsPublicRouter } from '#features/params/index'
import { resourcesAdminRouter, resourcesClientRouter } from '#features/resources/index'
import { rolesAdminRouter } from '#features/roles/index'
import { sessionsAdminRouter } from '#features/sessions/index'
import { usersAdminRouter } from '#features/users/index'
import { type AppRouterContext } from '#shared/router-context'
import {
  adminContract,
  clientContract,
  publicContract,
  type ContractScope,
} from '@verluma/contract'

/**
 * 聚合全部业务垂直切片的子路由并强类型绑定至 `@verluma/contract`（`admin` / `client` / `public` 三域）。
 * 各业务切片的具体 Handler 绑定内聚在 `features/<domain>/router.ts`。
 * `satisfies Record<ContractScope, AnyRouter>` 保证新增/删除作用域时编译期强制补齐实现。
 */
export function createAppRouters() {
  const pub = implement(publicContract).$context<AppRouterContext>()
  const cli = implement(clientContract).$context<AppRouterContext>()
  const adm = implement(adminContract).$context<AppRouterContext>()

  return {
    admin: adm.router({
      auth: authAdminRouter,
      dicts: dictsAdminRouter,
      params: paramsAdminRouter,
      resources: resourcesAdminRouter,
      departments: departmentsAdminRouter,
      roles: rolesAdminRouter,
      users: usersAdminRouter,
      sessions: sessionsAdminRouter,
      auditLogs: auditLogsAdminRouter,
      exports: exportsAdminRouter,
      imports: importsAdminRouter,
      notices: noticesAdminRouter,
      notifications: notificationsAdminRouter,
      dashboard: dashboardAdminRouter,
      ops: opsAdminRouter,
    }),
    client: cli.router({
      auth: authClientRouter,
      dicts: dictsClientRouter,
      params: paramsClientRouter,
      resources: resourcesClientRouter,
    }),
    public: pub.router({
      dicts: dictsPublicRouter,
      params: paramsPublicRouter,
    }),
  } satisfies Record<ContractScope, AnyRouter>
}
