// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { type ContractScope } from './scopes.ts'

import { contract as ai_admin } from './domains/ai/admin.ts'
import { contract as approvals_admin } from './domains/approvals/admin.ts'
import { contract as auditLogs_admin } from './domains/audit-logs/admin.ts'
import { contract as auth_admin } from './domains/auth/admin.ts'
import { contract as auth_client } from './domains/auth/client.ts'
import { contract as contextEngine_admin } from './domains/context-engine/admin.ts'
import { contract as dashboard_admin } from './domains/dashboard/admin.ts'
import { contract as departments_admin } from './domains/departments/admin.ts'
import { contract as dicts_admin } from './domains/dicts/admin.ts'
import { contract as dicts_client } from './domains/dicts/client.ts'
import { contract as dicts_public } from './domains/dicts/public.ts'
import { contract as enterpriseIdentity_admin } from './domains/enterprise-identity/admin.ts'
import { contract as exports_admin } from './domains/exports/admin.ts'
import { contract as externalDicts_admin } from './domains/external-dicts/admin.ts'
import { contract as externalNotices_admin } from './domains/external-notices/admin.ts'
import { contract as imports_admin } from './domains/imports/admin.ts'
import { contract as notices_admin } from './domains/notices/admin.ts'
import { contract as notifications_admin } from './domains/notifications/admin.ts'
import { contract as ops_admin } from './domains/ops/admin.ts'
import { contract as params_admin } from './domains/params/admin.ts'
import { contract as params_client } from './domains/params/client.ts'
import { contract as params_public } from './domains/params/public.ts'
import { contract as proposals_admin } from './domains/proposals/admin.ts'
import { contract as resources_admin } from './domains/resources/admin.ts'
import { contract as resources_client } from './domains/resources/client.ts'
import { contract as roles_admin } from './domains/roles/admin.ts'
import { contract as users_admin } from './domains/users/admin.ts'

export * from './domains/ai/schema.ts'
export * from './domains/approvals/schema.ts'
export * from './domains/audit-logs/schema.ts'
export * from './domains/auth/schema.ts'
export * from './domains/context-engine/schema.ts'
export * from './domains/dashboard/schema.ts'
export * from './domains/departments/schema.ts'
export * from './domains/dicts/schema.ts'
export * from './domains/enterprise-identity/schema.ts'
export * from './domains/exports/schema.ts'
export * from './domains/external-dicts/schema.ts'
export * from './domains/external-notices/schema.ts'
export * from './domains/imports/schema.ts'
export * from './domains/notices/schema.ts'
export * from './domains/notifications/schema.ts'
export * from './domains/ops/schema.ts'
export * from './domains/params/schema.ts'
export * from './domains/printing/schema.ts'
export * from './domains/proposals/schema.ts'
export * from './domains/resources/schema.ts'
export * from './domains/roles/schema.ts'
export * from './domains/users/schema.ts'

export type AdminContract = {
  ai: typeof ai_admin,
  approvals: typeof approvals_admin,
  auditLogs: typeof auditLogs_admin,
  auth: typeof auth_admin,
  contextEngine: typeof contextEngine_admin,
  dashboard: typeof dashboard_admin,
  departments: typeof departments_admin,
  dicts: typeof dicts_admin,
  enterpriseIdentity: typeof enterpriseIdentity_admin,
  exports: typeof exports_admin,
  externalDicts: typeof externalDicts_admin,
  externalNotices: typeof externalNotices_admin,
  imports: typeof imports_admin,
  notices: typeof notices_admin,
  notifications: typeof notifications_admin,
  ops: typeof ops_admin,
  params: typeof params_admin,
  proposals: typeof proposals_admin,
  resources: typeof resources_admin,
  roles: typeof roles_admin,
  users: typeof users_admin,
}
export const adminContract: AdminContract = {
  ai: ai_admin,
  approvals: approvals_admin,
  auditLogs: auditLogs_admin,
  auth: auth_admin,
  contextEngine: contextEngine_admin,
  dashboard: dashboard_admin,
  departments: departments_admin,
  dicts: dicts_admin,
  enterpriseIdentity: enterpriseIdentity_admin,
  exports: exports_admin,
  externalDicts: externalDicts_admin,
  externalNotices: externalNotices_admin,
  imports: imports_admin,
  notices: notices_admin,
  notifications: notifications_admin,
  ops: ops_admin,
  params: params_admin,
  proposals: proposals_admin,
  resources: resources_admin,
  roles: roles_admin,
  users: users_admin,
}

export type ClientContract = {
  auth: typeof auth_client,
  dicts: typeof dicts_client,
  params: typeof params_client,
  resources: typeof resources_client,
}
export const clientContract: ClientContract = {
  auth: auth_client,
  dicts: dicts_client,
  params: params_client,
  resources: resources_client,
}

export type PublicContract = {
  dicts: typeof dicts_public,
  params: typeof params_public,
}
export const publicContract: PublicContract = {
  dicts: dicts_public,
  params: params_public,
}

/** 各契约作用域对应的聚合 router（与 scopes.ts 声明顺序保持单一真理源） */
export const CONTRACT_ROUTERS = {
  admin: adminContract,
  client: clientContract,
  public: publicContract,
} as const satisfies Record<ContractScope, Record<string, unknown>>
