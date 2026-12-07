import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { userNotifications, users } from '@verluma/db/schema'

import { createTasks } from './tasks.ts'

describe('站内信清理任务', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })

  it.effect('按 90 天保留期清理站内信，保留边界与新消息', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const cutoff = now.subtract({ hours: 90 * 24 })
          const [owner] = yield* db.use((d) =>
            d.insert(users).values({ name: '清理测试用户', username: 'cleanup-user' }).returning(),
          )
          const notification = { recipientId: owner!.id, content: '测试消息' }
          yield* db.use((d) =>
            d.insert(userNotifications).values([
              { ...notification, title: '过期', createdAt: cutoff.subtract({ seconds: 1 }) },
              { ...notification, title: '边界', createdAt: cutoff },
              { ...notification, title: '保留', createdAt: now },
            ]),
          )
          const [task] = createTasks()
          const run = task.execute(
            {},
            {
              taskName: task.name,
              runId: 'cleanup-test',
              traceId: 'cleanup-test',
              attempt: 1,
              signal: new AbortController().signal,
            },
          )
          assert.deepEqual(yield* run, { notifications: 1 })
          assert.sameMembers(
            yield* db
              .use((d) => d.select({ title: userNotifications.title }).from(userNotifications))
              .pipe(Effect.map((rows) => rows.map(({ title }) => title))),
            ['边界', '保留'],
          )
          assert.deepEqual(yield* run, { notifications: 0 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )
})
