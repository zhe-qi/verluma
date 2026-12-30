import { sql } from 'drizzle-orm'
import {
  check,
  bigint,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

import {
  pgInstant,
  pgInstantNow,
  tenantColumns,
  tenantRlsPolicy,
  uuidV7PrimaryKey,
} from '../columns.ts'
import { users } from './auth.ts'

export const enterpriseConnectors = pgTable.withRLS(
  'enterprise_connectors',
  {
    id: uuidV7PrimaryKey(),
    ...tenantColumns,
    platform: text('platform', { enum: ['dingtalk', 'feishu', 'wecom'] }).notNull(),
    enterpriseId: text('enterprise_id').notNull(),
    appId: text('app_id').notNull(),
    credentials: text('credentials').notNull(),
    version: bigint('version', { mode: 'bigint' }).default(0n).notNull(),
    lastSuccessAt: pgInstant('last_success_at'),
  },
  (t) => [
    check('enterprise_connectors_platform_ck', sql`${t.platform} in ('dingtalk','feishu','wecom')`),
    unique('enterprise_connectors_tenant_id_uq').on(t.tenantId, t.id),
    unique('enterprise_connectors_app_uq').on(t.tenantId, t.platform, t.enterpriseId, t.appId),
    tenantRlsPolicy('enterprise_connectors_tenant_isolation'),
  ],
)

export const enterpriseIdentities = pgTable.withRLS(
  'enterprise_identities',
  {
    id: uuidV7PrimaryKey(),
    ...tenantColumns,
    connectorId: uuid('connector_id').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: text('status', { enum: ['active', 'left', 'out_of_scope', 'pending'] }).notNull(),
    departmentIds: uuid('department_ids').array().notNull(),
    verifiedAt: pgInstantNow('verified_at'),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.connectorId],
      foreignColumns: [enterpriseConnectors.tenantId, enterpriseConnectors.id],
    }),
    check(
      'enterprise_identities_status_ck',
      sql`${t.status} in ('active','left','out_of_scope','pending')`,
    ),
    unique('enterprise_identities_subject_uq').on(
      t.tenantId,
      t.connectorId,
      t.subjectType,
      t.subjectId,
    ),
    unique('enterprise_identities_account_uq').on(t.tenantId, t.connectorId, t.userId),
    index('enterprise_identities_user_idx').on(t.userId),
    tenantRlsPolicy('enterprise_identities_tenant_isolation'),
  ],
)

export const enterpriseSyncRuns = pgTable.withRLS(
  'enterprise_sync_runs',
  {
    id: uuidV7PrimaryKey(),
    ...tenantColumns,
    connectorId: uuid('connector_id').notNull(),
    version: bigint('version', { mode: 'bigint' }).notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    state: text('state', {
      enum: ['failed', 'preview', 'applied', 'blocked', 'running'],
    }).notNull(),
    report: jsonb('report').notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.connectorId],
      foreignColumns: [enterpriseConnectors.tenantId, enterpriseConnectors.id],
    }),
    check(
      'enterprise_sync_runs_state_ck',
      sql`${t.state} in ('failed','preview','applied','blocked','running')`,
    ),
    unique('enterprise_sync_runs_version_uq').on(t.tenantId, t.connectorId, t.version),
    index('enterprise_sync_runs_actor_idx').on(t.actorId),
    tenantRlsPolicy('enterprise_sync_runs_tenant_isolation'),
  ],
)
