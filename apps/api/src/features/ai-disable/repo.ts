import { randomUUID } from 'node:crypto'

import { and, eq, gt } from 'drizzle-orm'
import { Effect } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { authorityDigest, digest } from '#shared/proposal-digest'
import type { AuthenticatedUser } from '#shared/request-context'
import { type DisableViewSchema, UuidSchema } from '@verluma/contract'
import { aiRuns } from '@verluma/db/schema'

const viewState = z.strictObject({
  scope: z.string(),
  selectionVersion: z.int().nonnegative(),
  selectionDigest: z.string().nullable(),
  task: z
    .strictObject({
      runId: UuidSchema,
      preview: z.strictObject({ ids: z.array(UuidSchema), digest: z.string() }).nullable(),
    })
    .nullable(),
})
type DisableState = z.infer<typeof viewState>
export const staleSelection = () =>
  appError(
    'CONFLICT',
    { resource: '选择预览' },
    {
      message: '选择或账号状态已变化，请重新发起预览',
    },
  )

export const lockDisableViewRepo = Effect.fnUntraced(function* (
  view: z.infer<typeof DisableViewSchema>,
  session: {
    actor: AuthenticatedUser
    sessionId: string
    traceId: string
  },
  initialize: boolean,
) {
  const { actor, sessionId, traceId } = session
  const tabId = view.tabId.toLowerCase()
  const scope = digest([
    'disable-selection',
    sessionId,
    authorityDigest(actor),
    tabId,
    view.viewVersion,
  ])
  // UUIDv8 用作视图互斥键。完整摘要也存入状态，防止键冲突或错读其他类型的任务。
  const id = [
    scope.slice(0, 8),
    scope.slice(8, 12),
    '8' + scope.slice(13, 16),
    '8' + scope.slice(17, 20),
    scope.slice(20, 32),
  ].join('-')
  const db = yield* DbService
  if (initialize) {
    const now = yield* currentInstant
    yield* db.use((d) =>
      d
        .insert(aiRuns)
        .values({
          id,
          actorId: actor.id,
          departmentId: actor.departmentId,
          traceId,
          tabId,
          viewVersion: view.viewVersion,
          callId: randomUUID(),
          state: {
            scope,
            selectionVersion: 0,
            selectionDigest: null,
            task: null,
          } satisfies DisableState,
          createdAt: now,
          expiresAt: now.add({ minutes: 5 }),
        })
        .onConflictDoNothing({ target: aiRuns.id }),
    )
  }
  const [row] = yield* db.use((d) => d.select().from(aiRuns).where(eq(aiRuns.id, id)).for('update'))
  if (!row) {
    return undefined
  }
  const state = viewState.safeParse(row.state)
  if (
    !state.success ||
    state.data.scope !== scope ||
    row.actorId !== actor.id ||
    row.departmentId !== actor.departmentId ||
    row.tabId !== tabId ||
    row.viewVersion !== view.viewVersion
  ) {
    return yield* staleSelection()
  }
  return { row, state: state.data }
})

export const saveDisableViewRepo = Effect.fnUntraced(function* (
  row: typeof aiRuns.$inferSelect,
  state: DisableState,
  renewTraceId?: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [updated] = yield* db.use((d) =>
    d
      .update(aiRuns)
      .set({
        state,
        version: row.version + 1,
        ...(renewTraceId === undefined
          ? {}
          : {
              traceId: renewTraceId,
              callId: state.task?.runId ?? randomUUID(),
              createdAt: now,
              expiresAt: now.add({ minutes: 5 }),
            }),
      })
      .where(
        and(
          eq(aiRuns.id, row.id),
          eq(aiRuns.version, row.version),
          renewTraceId === undefined ? gt(aiRuns.expiresAt, now) : undefined,
        ),
      )
      .returning({ id: aiRuns.id }),
  )
  if (!updated) {
    return yield* staleSelection()
  }
})
