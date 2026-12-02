import type { Table } from 'drizzle-orm'

import type { AllAuditEvents, AuditActionsByResource } from '@verluma/contract'

import type * as schema from './schema/index.ts'

type TableName = Extract<(typeof schema)[keyof typeof schema], Table>['_']['name']
type Singular<Name extends string> = Name extends `${infer Base}s` ? Base : Name

/** 缓存是逻辑资源，其余审计声明必须指向实际表的单数名。 */
export type AssertValidAuditResource<Name extends Singular<TableName> | 'ops_cache'> = Name

export type AuditResource = AssertValidAuditResource<AllAuditEvents['resourceType']>
export type AuditEvent<Resource extends AuditResource = AuditResource> =
  Resource extends AuditResource
    ? { readonly resourceType: Resource; readonly action: AuditActionsByResource[Resource] }
    : never
