import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import type { ProposalDiff, ProposalResult, ProposedChange } from '@verluma/contract'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'

// 会话与模型消息可清理，决定证据和跨请求幂等键独立保留。
export const proposals = pgTable(
  'proposals',
  {
    id: uuidV7PrimaryKey(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    departmentId: uuid('department_id'),
    authorityHash: text('authority_hash').notNull(),
    source: text('source', { enum: ['embedded', 'external'] }).notNull(),
    client: text('client').notNull(),
    callId: text('call_id').notNull(),
    delegation: jsonb('delegation'),
    retryKey: text('retry_key').notNull().unique(),
    change: jsonb('change').$type<ProposedChange>().notNull(),
    diff: jsonb('diff').$type<ProposalDiff>().notNull(),
    digest: text('digest').notNull(),
    revision: integer('revision').notNull(),
    version: integer('version').notNull().default(1),
    state: text('state', {
      enum: ['pending', 'review', 'confirmed', 'approved', 'cancelled', 'rejected', 'invalid'],
    })
      .notNull()
      .default('pending'),
    reviewerId: uuid('reviewer_id').references(() => users.id, { onDelete: 'restrict' }),
    submittedAt: pgInstant('submitted_at'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    decidedAt: pgInstant('decided_at'),
    result: jsonb('result').$type<ProposalResult>(),
    auditIds: uuid('audit_ids').array(),
    createdAt: pgInstantNow('created_at'),
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (t) => [
    check('proposals_source_ck', sql`${t.source} in ('embedded','external')`),
    check(
      'proposals_state_ck',
      sql`${t.state} in ('pending','review','confirmed','approved','cancelled','rejected','invalid')`,
    ),
    index('proposals_actor_idx').on(t.actorId, t.id),
    index('proposals_reviewer_idx').on(t.reviewerId, t.id),
    index('proposals_decider_idx').on(t.decidedBy),
  ],
)
