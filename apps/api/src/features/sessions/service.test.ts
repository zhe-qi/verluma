import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { instantToDate } from '@verluma/db/columns'
import { sessions, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { listOnlineSessions } from './service.ts'

const superAdmin: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  name: '系统超管',
  email: 'admin@verluma.dev',
  isSuperAdmin: true,
  isDisabled: false,
  departmentId: SEED_IDS.deptHq,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

const requestContext: RequestContext = {
  traceId: 'trace-sessions-test',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
  authMode: 'cookie',
  sessionId: 'sess-current',
  user: superAdmin,
}

describe('在线会话列表过滤（PGlite）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('在线会话列表排除已软删除用户的残留会话', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const nowMs = yield* Clock.currentTimeMillis
          const now = instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs))
          const expiresAt = instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000))
          const activeSessionId = '0195b4e2-0000-7000-8000-000000000951'
          const deletedUserSessionId = '0195b4e2-0000-7000-8000-000000000952'

          yield* db.use((d) =>
            d.insert(sessions).values([
              {
                id: activeSessionId,
                token: 'tok-active-session',
                userId: SEED_IDS.userSuperAdmin,
                expiresAt,
              },
              {
                id: deletedUserSessionId,
                token: 'tok-soft-deleted-user-session',
                userId: SEED_IDS.userMember,
                expiresAt,
              },
            ]),
          )
          // 模拟历史残留：用户已软删除但会话尚未清理
          yield* db.use((d) =>
            d.update(users).set({ deletedAt: now }).where(eq(users.id, SEED_IDS.userMember)),
          )

          const page = yield* listOnlineSessions({
            page: 1,
            pageSize: 20,
            sortBy: 'createdAt',
            sortOrder: 'desc',
          })

          assert.equal(page.pagination.total, 1)
          assert.deepEqual(
            page.items.map((item) => item.id),
            [activeSessionId],
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, requestContext),
        Effect.provideService(CurrentActor, superAdmin),
        Effect.provide(harness.dbLayer),
      ),
  )
})
