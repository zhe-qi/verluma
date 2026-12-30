import { sql } from 'drizzle-orm'
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

import type {
  ApprovalEventKind,
  ApprovalExecutionStatus,
  ApprovalGraph,
  ApprovalInstanceStatus,
  ApprovalNodeStatus,
} from '@verluma/contract'

import { baseColumns, pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'

export const approvalDefinitions = pgTable(
  'approval_definitions',
  {
    ...baseColumns,
    key: text('key').notNull().unique(),
    name: text('name').notNull(),
    businessType: text('business_type').notNull(),
    graph: jsonb('graph').$type<ApprovalGraph>().notNull(),
    revision: integer('revision').notNull().default(1),
    publishedVersion: integer('published_version'),
  },
  (t) => [
    unique('approval_definitions_type_uq').on(t.businessType, t.id),
    index('approval_definitions_list_idx').on(t.createdAt.desc(), t.id.desc()),
  ],
)
export const approvalActiveDefinitions = pgTable(
  'approval_active_definitions',
  {
    businessType: text('business_type').primaryKey(),
    definitionId: uuid('definition_id')
      .notNull()
      .unique()
      .references(() => approvalDefinitions.id, { onDelete: 'restrict' }),
  },
  (t) => [
    foreignKey({
      name: 'approval_active_definitions_type_fk',
      columns: [t.businessType, t.definitionId],
      foreignColumns: [approvalDefinitions.businessType, approvalDefinitions.id],
    }),
  ],
)

export const approvalVersions = pgTable(
  'approval_versions',
  {
    id: uuidV7PrimaryKey(),
    definitionId: uuid('definition_id')
      .notNull()
      .references(() => approvalDefinitions.id, { onDelete: 'restrict' }),
    version: integer('version').notNull(),
    graph: jsonb('graph').$type<ApprovalGraph>().notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (t) => [
    unique('approval_versions_number_uq').on(t.definitionId, t.version),
    unique('approval_versions_identity_uq').on(t.id, t.definitionId, t.version),
    index('approval_versions_list_idx').on(t.definitionId, t.createdAt.desc(), t.id.desc()),
  ],
)
export const approvalInstances = pgTable(
  'approval_instances',
  {
    ...baseColumns,
    definitionId: uuid('definition_id').notNull(),
    versionId: uuid('version_id').notNull(),
    version: integer('version').notNull(),
    definitionName: text('definition_name').notNull(),
    businessType: text('business_type').notNull(),
    businessId: text('business_id').notNull(),
    businessVersion: text('business_version').notNull(),
    summary: text('summary').notNull(),
    fields: jsonb('fields').$type<Record<string, number>>().notNull(),
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: text('status').$type<ApprovalInstanceStatus>().notNull().default('pending'),
    executionStatus: text('execution_status')
      .$type<ApprovalExecutionStatus>()
      .notNull()
      .default('none'),
    executionError: text('execution_error'),
    currentNodeId: uuid('current_node_id'),
    resubmissionOf: uuid('resubmission_of').references((): AnyPgColumn => approvalInstances.id, {
      onDelete: 'restrict',
    }),
  },
  (t) => [
    foreignKey({
      name: 'approval_instances_version_fk',
      columns: [t.versionId, t.definitionId, t.version],
      foreignColumns: [
        approvalVersions.id,
        approvalVersions.definitionId,
        approvalVersions.version,
      ],
    }).onDelete('restrict'),
    foreignKey({
      name: 'approval_instances_type_fk',
      columns: [t.businessType, t.definitionId],
      foreignColumns: [approvalDefinitions.businessType, approvalDefinitions.id],
    }),
    foreignKey({
      name: 'approval_instances_node_fk',
      columns: [t.id, t.currentNodeId],
      foreignColumns: nodeOwnerColumns(),
    }),
    uniqueIndex('approval_instances_active_business_uq')
      .on(t.businessType, t.businessId)
      .where(sql`${t.status}='pending'`),
    index('approval_instances_owner_list_idx').on(t.applicantId, t.createdAt.desc(), t.id.desc()),
    check(
      'approval_instances_state_ck',
      sql`(${t.status}='pending' and ${t.executionStatus}='none') or (${t.status} in ('approved','rejected','withdrawn','expired') and ${t.executionStatus} in ('pending','succeeded','failed') and ${t.currentNodeId} is null)`,
    ),
  ],
)
// 节点和实例互相引用，在 Drizzle 读取表约束时解析节点列。
function nodeOwnerColumns(): [AnyPgColumn, AnyPgColumn] {
  return [approvalNodes.instanceId, approvalNodes.id]
}
export const approvalNodes = pgTable(
  'approval_nodes',
  {
    id: uuidV7PrimaryKey(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => approvalInstances.id, { onDelete: 'restrict' }),
    stepId: text('step_id').notNull(),
    title: text('title').notNull(),
    quorum: integer('quorum').notNull(),
    status: text('status').$type<ApprovalNodeStatus>().notNull().default('active'),
    deadlineAt: pgInstant('deadline_at').notNull(),
    createdAt: pgInstantNow('created_at'),
    lastRemindedAt: pgInstant('last_reminded_at'),
  },
  (t) => [
    unique('approval_nodes_owner_uq').on(t.instanceId, t.id),
    unique('approval_nodes_step_uq').on(t.instanceId, t.stepId),
    uniqueIndex('approval_nodes_active_uq')
      .on(t.instanceId)
      .where(sql`${t.status}='active'`),
    check(
      'approval_nodes_status_ck',
      sql`${t.status} in ('active','approved','rejected','withdrawn','expired') and ${t.quorum}>0`,
    ),
  ],
)
export const approvalAssignments = pgTable(
  'approval_assignments',
  {
    nodeId: uuid('node_id')
      .notNull()
      .references(() => approvalNodes.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.userId] }),
    index('approval_assignments_user_idx').on(t.userId, t.nodeId),
  ],
)
export const approvalVotes = pgTable(
  'approval_votes',
  {
    nodeId: uuid('node_id').notNull(),
    userId: uuid('user_id').notNull(),
    decision: text('decision').$type<'approve' | 'reject'>().notNull(),
    reason: text('reason'),
    createdAt: pgInstantNow('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.userId] }),
    foreignKey({
      columns: [t.nodeId, t.userId],
      foreignColumns: [approvalAssignments.nodeId, approvalAssignments.userId],
    }).onDelete('restrict'),
    check(
      'approval_votes_reason_ck',
      sql`${t.decision}='approve' or (${t.decision}='reject' and ${t.reason} is not null and length(trim(${t.reason}))>0)`,
    ),
    index('approval_votes_user_idx').on(t.userId, t.nodeId),
  ],
)
export const approvalEvents = pgTable(
  'approval_events',
  {
    id: uuidV7PrimaryKey(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => approvalInstances.id, { onDelete: 'restrict' }),
    nodeId: uuid('node_id').references(() => approvalNodes.id, { onDelete: 'restrict' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'restrict' }),
    kind: text('kind').$type<ApprovalEventKind>().notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'approval_events_owner_fk',
      columns: [t.instanceId, t.nodeId],
      foreignColumns: [approvalNodes.instanceId, approvalNodes.id],
    }),
    index('approval_events_instance_idx').on(t.instanceId, t.createdAt, t.id),
  ],
)
