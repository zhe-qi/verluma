import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

import { type WorkbenchDefinition } from '@verluma/contract'

import { baseColumns } from '../columns.ts'
import { users } from './auth.ts'

export const workbenchVersions = pgTable(
  'workbench_versions',
  {
    id: baseColumns.id,
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    requestId: uuid('request_id').notNull(),
    requestHash: text('request_hash').notNull(),
    sourceVersionId: uuid('source_version_id'),
    presetRevision: text('preset_revision'),
    conversationId: uuid('conversation_id'),
    title: text('title').notNull(),
    definition: jsonb('definition').$type<WorkbenchDefinition>().notNull(),
    selected: boolean('selected').notNull(),
    revision: integer('revision').notNull(),
    createdAt: baseColumns.createdAt,
  },
  (table) => [
    unique('workbench_versions_request_uq').on(table.userId, table.requestId),
    unique('workbench_versions_owner_uq').on(table.userId, table.id),
    foreignKey({
      columns: [table.userId, table.sourceVersionId],
      foreignColumns: [table.userId, table.id],
      name: 'workbench_versions_source_fk',
    }),
    check(
      'workbench_versions_source',
      sql`(${table.sourceVersionId} is null) <> (${table.presetRevision} is null)`,
    ),
    check(
      'workbench_versions_size',
      sql`char_length(${table.title}) between 1 and 80 and ${table.revision} >= 0`,
    ),
    index('workbench_versions_history_idx').on(
      table.userId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
)

export const workbenchSelections = pgTable(
  'workbench_selections',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'restrict' }),
    versionId: uuid('version_id'),
    revision: integer('revision').notNull(),
    updatedAt: baseColumns.updatedAt,
  },
  (table) => [
    check('workbench_selections_revision', sql`${table.revision} > 0`),
    foreignKey({
      columns: [table.userId, table.versionId],
      foreignColumns: [workbenchVersions.userId, workbenchVersions.id],
      name: 'workbench_selections_owner_fk',
    }),
  ],
)
