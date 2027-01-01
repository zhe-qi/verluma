// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { implement, type Router } from '@orpc/server'

import { adminRouter as ai_adminRouter } from '#features/ai/router'
import { adminRouter as approvals_adminRouter } from '#features/approvals/router'
import { adminRouter as auditLogs_adminRouter } from '#features/audit-logs/router'
import {
  adminRouter as auth_adminRouter,
  clientRouter as auth_clientRouter,
} from '#features/auth/router'
import { adminRouter as contextEngine_adminRouter } from '#features/context-engine/router'
import { adminRouter as dashboard_adminRouter } from '#features/dashboard/router'
import { adminRouter as departments_adminRouter } from '#features/departments/router'
import {
  adminRouter as dicts_adminRouter,
  clientRouter as dicts_clientRouter,
  publicRouter as dicts_publicRouter,
} from '#features/dicts/router'
import { adminRouter as enterpriseIdentity_adminRouter } from '#features/enterprise-identity/router'
import { adminRouter as exports_adminRouter } from '#features/exports/router'
import { adminRouter as externalDicts_adminRouter } from '#features/external-dicts/router'
import { adminRouter as externalNotices_adminRouter } from '#features/external-notices/router'
import { adminRouter as imports_adminRouter } from '#features/imports/router'
import { adminRouter as notices_adminRouter } from '#features/notices/router'
import { adminRouter as notifications_adminRouter } from '#features/notifications/router'
import { adminRouter as ops_adminRouter } from '#features/ops/router'
import {
  adminRouter as params_adminRouter,
  clientRouter as params_clientRouter,
  publicRouter as params_publicRouter,
} from '#features/params/router'
import { adminRouter as proposals_adminRouter } from '#features/proposals/router'
import {
  adminRouter as resources_adminRouter,
  clientRouter as resources_clientRouter,
} from '#features/resources/router'
import { adminRouter as roles_adminRouter } from '#features/roles/router'
import { adminRouter as users_adminRouter } from '#features/users/router'
import { type AppRouterContext } from '#shared/router-context'
import {
  adminContract,
  clientContract,
  publicContract,
  type ContractScope,
} from '@verluma/contract'

export function createAppRouters() {
  const adminImpl = implement(adminContract).$context<AppRouterContext>()
  const clientImpl = implement(clientContract).$context<AppRouterContext>()
  const publicImpl = implement(publicContract).$context<AppRouterContext>()

  return {
    admin: adminImpl.router({
      ai: ai_adminRouter,
      approvals: approvals_adminRouter,
      auditLogs: auditLogs_adminRouter,
      auth: auth_adminRouter,
      contextEngine: contextEngine_adminRouter,
      dashboard: dashboard_adminRouter,
      departments: departments_adminRouter,
      dicts: dicts_adminRouter,
      enterpriseIdentity: enterpriseIdentity_adminRouter,
      exports: exports_adminRouter,
      externalDicts: externalDicts_adminRouter,
      externalNotices: externalNotices_adminRouter,
      imports: imports_adminRouter,
      notices: notices_adminRouter,
      notifications: notifications_adminRouter,
      ops: ops_adminRouter,
      params: params_adminRouter,
      proposals: proposals_adminRouter,
      resources: resources_adminRouter,
      roles: roles_adminRouter,
      users: users_adminRouter,
    }),
    client: clientImpl.router({
      auth: auth_clientRouter,
      dicts: dicts_clientRouter,
      params: params_clientRouter,
      resources: resources_clientRouter,
    }),
    public: publicImpl.router({
      dicts: dicts_publicRouter,
      params: params_publicRouter,
    }),
  } satisfies Record<ContractScope, Router<AppRouterContext>>
}
