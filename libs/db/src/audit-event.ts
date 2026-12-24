import type { Table } from 'drizzle-orm'

import type { AllAuditEvents, AuditActionsByResource } from '@verluma/contract'

import type * as schema from './schema/index.ts'

type TableName = Extract<(typeof schema)[keyof typeof schema], Table>['_']['name']
type Singular<Name extends string> = Name extends `${infer Base}s` ? Base : Name

/** 未知外部工具、文件型技能和缓存没有业务表，其余审计声明必须指向实际表的单数名。 */
type LogicalResource = 'ops_cache' | 'external' | 'business_skill'
export type AssertValidAuditResource<Name extends Singular<TableName> | LogicalResource> = Name

export type AuditResource = AssertValidAuditResource<AllAuditEvents['resourceType']>
export type AuditEvent<Resource extends AuditResource = AuditResource> =
  Resource extends AuditResource
    ? { readonly resourceType: Resource; readonly action: AuditActionsByResource[Resource] }
    : never
