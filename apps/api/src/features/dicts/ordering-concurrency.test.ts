import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { Deferred, Effect, Fiber } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { dictItems, dictTypes } from '@verluma/db/schema'

import { listDictItems, moveDictItem } from './service.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 多连接字典项排序', () => {
  it.effect('并发移动等待同一父记录，提交后用最新顺序计算第二次位移', () => {
    const dictTypeId = randomUUID()
    const rows = ['a', 'b', 'c', 'd', 'e'].map((value, sortOrder) => ({
      dictTypeId,
      id: randomUUID(),
      value,
      label: value,
      sortOrder,
    }))
    const [a, b, , d] = rows
    const actor: AuthenticatedUser = {
      id: randomUUID(),
      email: 'dict-order@example.test',
      name: '测试管理员',
      departmentId: null,
      isSuperAdmin: true,
      isDisabled: false,
      dataScope: 'ALL',
      visibleDepartmentIds: [],
      roles: [],
    }

    return Effect.gen(function* () {
      const db = yield* DbService
      yield* Effect.acquireUseRelease(
        db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((client) =>
              client
                .insert(dictTypes)
                .values({ id: dictTypeId, code: dictTypeId, name: '并发字典' }),
            )
            yield* db.use((client) => client.insert(dictItems).values(rows))
          }),
        ),
        () =>
          Effect.gen(function* () {
            const startSecond = yield* Deferred.make<void>()
            const pid = yield* Deferred.make<number>()
            const second = yield* Effect.forkChild(
              db.withTransaction(
                Effect.gen(function* () {
                  const [row] = yield* db.executeRows<{ pid: number }>(
                    sql`select pg_backend_pid() as pid`,
                  )
                  yield* Deferred.succeed(pid, row!.pid)
                  yield* Deferred.await(startSecond)
                  return yield* moveDictItem({
                    dictTypeId,
                    id: b!.id,
                    targetId: d!.id,
                    placement: 'after',
                  })
                }),
              ),
            )
            const waiterPid = yield* Deferred.await(pid)

            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* moveDictItem({ dictTypeId, id: d!.id, targetId: a!.id, placement: 'before' })
                yield* Deferred.succeed(startSecond, undefined)
                // 先确认另一条连接确实在等待行锁，再释放第一次移动的事务。
                for (let attempt = 0; attempt < 100; attempt++) {
                  const [lock] = yield* db.executeRows<{ blocked: boolean }>(
                    sql`select pg_backend_pid() = any(pg_blocking_pids(${waiterPid})) as blocked`,
                  )
                  if (lock?.blocked) {
                    return
                  }
                  yield* db.executeRows(sql`select pg_sleep(0.01)`)
                }
                return yield* Effect.die(new Error('第二次移动未等待第一次移动的事务'))
              }),
            )

            assert.deepStrictEqual(yield* Fiber.join(second), { moved: true })
            const { items } = yield* listDictItems({
              dictTypeId,
              page: 1,
              pageSize: 50,
              sortBy: 'sortOrder',
              sortOrder: 'asc',
            })
            assert.deepStrictEqual(
              items.map((item) => item.value),
              ['d', 'b', 'a', 'c', 'e'],
            )
          }),
        () =>
          db
            .use((client) => client.delete(dictTypes).where(eq(dictTypes.id, dictTypeId)))
            .pipe(Effect.orDie),
      )
    }).pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(AuditService.layerStub()),
      Effect.provide(DbService.layerPostgres(pgUrl!)),
    )
  })
})
