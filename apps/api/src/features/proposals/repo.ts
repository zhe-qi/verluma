import { sql, inArray, and, asc, desc, eq, gt, isNull, lt, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { keywordFilter } from '#shared/sql-filters'
import { userRoles, roles, dictTypes, dictItems, proposals } from '@verluma/db/schema'

export type ProposalRow = typeof proposals.$inferSelect
export const readProposalRepo = Effect.fnUntraced(function* (id: string, viewer: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select()
      .from(proposals)
      .where(
        and(
          eq(proposals.id, id),
          or(eq(proposals.actorId, viewer), eq(proposals.reviewerId, viewer)),
        ),
      )
      .for('update'),
  )
  return row
})
export const byRetryKeyRepo = Effect.fnUntraced(function* (key: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => d.select().from(proposals).where(eq(proposals.retryKey, key)))
  return row
})
export const embeddedExportsRepo = Effect.fnUntraced(function* (actorId: string, keys: string[]) {
  if (!keys.length) {
    return []
  }
  return yield* (yield* DbService).use((d) =>
    d
      .select()
      .from(proposals)
      .where(
        and(
          eq(proposals.actorId, actorId),
          eq(proposals.source, 'embedded'),
          inArray(proposals.retryKey, keys),
          sql`${proposals.change}->>'kind' = 'export'`,
        ),
      )
      .limit(2),
  )
})

export const insertProposalRepo = Effect.fnUntraced(function* (
  input: typeof proposals.$inferInsert,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .insert(proposals)
      .values(input)
      .onConflictDoNothing({ target: proposals.retryKey })
      .returning(),
  )
  return row
})
export const pageRepo = Effect.fnUntraced(function* (actor: string, before?: string, limit = 20) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: proposals.id,
        createdAt: proposals.createdAt,
        reviewerId: proposals.reviewerId,
        revision: proposals.revision,
        state: proposals.state,
        expiresAt: proposals.expiresAt,
      })
      .from(proposals)
      .where(
        and(
          or(eq(proposals.actorId, actor), eq(proposals.reviewerId, actor)),
          before ? lt(proposals.id, before) : undefined,
        ),
      )
      .orderBy(desc(proposals.id))
      .limit(limit),
  )
})
export const advanceRepo = Effect.fnUntraced(function* (
  row: ProposalRow,
  now: Temporal.Instant,
  patch: Pick<ProposalRow, 'state'> &
    Partial<
      Pick<
        ProposalRow,
        'reviewerId' | 'submittedAt' | 'decidedBy' | 'decidedAt' | 'result' | 'auditIds'
      >
    >,
) {
  const db = yield* DbService
  const [updated] = yield* db.use((d) =>
    d
      .update(proposals)
      .set({ ...patch, version: row.version + 1 })
      .where(
        and(
          eq(proposals.id, row.id),
          eq(proposals.state, row.state),
          eq(proposals.version, row.version),
          eq(proposals.digest, row.digest),
          gt(proposals.expiresAt, now),
        ),
      )
      .returning(),
  )
  return updated
})
export const itemParentRepo = Effect.fnUntraced(function* (code: string, value: string) {
  const db = yield* DbService
  const [parent] = yield* db.use((d) =>
    d
      .select()
      .from(dictTypes)
      .where(
        and(eq(dictTypes.code, code), eq(dictTypes.status, 'active'), isNull(dictTypes.deletedAt)),
      )
      .for('update'),
  )
  if (!parent) {
    return
  }
  const [taken] = yield* db.use((d) =>
    d
      .select({ id: dictItems.id })
      .from(dictItems)
      .where(
        and(
          eq(dictItems.dictTypeId, parent.id),
          eq(dictItems.value, value),
          isNull(dictItems.deletedAt),
        ),
      )
      .limit(1),
  )
  if (taken) {
    return
  }
  return {
    id: parent.id,
    code,
    name: parent.name,
    isPublic: parent.isPublic,
    updatedAt: parent.updatedAt.toString(),
  }
})
export const exportRowsRepo = Effect.fnUntraced(function* (
  status: 'active' | 'disabled',
  keyword: string,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        id: dictTypes.id,
        code: dictTypes.code,
        name: dictTypes.name,
        status: dictTypes.status,
        sortOrder: dictTypes.sortOrder,
        createdAt: dictTypes.createdAt,
      })
      .from(dictTypes)
      .where(
        and(
          isNull(dictTypes.deletedAt),
          eq(dictTypes.status, status),
          keywordFilter(keyword || undefined, [dictTypes.code, dictTypes.name]),
        ),
      )
      .orderBy(asc(dictTypes.sortOrder), asc(dictTypes.id))
      .limit(101)
      .for('share'),
  )
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toString() }))
})

// 与用户行按相同顺序先后加锁，避免快照核对之后、批量停用之前目标角色发生变化。
export const lockParticipantRolesRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(inArray(userRoles.userId, ids), isNull(roles.deletedAt)))
      .orderBy(asc(roles.id))
      .for('share', { of: roles }),
  )
})
