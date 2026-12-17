import { randomUUID } from 'node:crypto'

import { eq, sql } from 'drizzle-orm'
import { Deferred, Effect, Fiber, Layer } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import type { AppError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { auditLogs, users } from '@verluma/db/schema'

// 两条业务连接分别持锁和等待，用 PG 锁表确认等待已经发生后才提交持锁事务。
export const whileWriterHoldsLock = Effect.fnUntraced(function* <A, E, R, B, F, S>(
  writer: Effect.Effect<A, E, R>,
  reader: Effect.Effect<B, F, S>,
  whileBlocked: Effect.Effect<unknown, AppError> = Effect.void,
) {
  const db = yield* DbService
  const start = yield* Deferred.make<void>()
  const pid = yield* Deferred.make<number>()
  const waiter = yield* Effect.forkChild(
    db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db.executeRows<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
        yield* Deferred.succeed(pid, row!.pid)
        yield* Deferred.await(start)
        return yield* reader
      }),
    ),
  )
  const waiterPid = yield* Deferred.await(pid)
  yield* db.withTransaction(
    Effect.gen(function* () {
      yield* writer
      yield* Deferred.succeed(start, undefined)
      for (let attempt = 0; attempt < 100; attempt++) {
        const [lock] = yield* db.executeRows<{ blocked: boolean }>(
          sql`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${waiterPid})) AS blocked`,
        )
        if (lock?.blocked) {
          yield* whileBlocked
          return
        }
        yield* db.executeRows(sql`SELECT pg_sleep(0.01)`)
      }
      return yield* Effect.die(new Error('等待方未进入预期的数据库行锁等待'))
    }),
  )
  return yield* Fiber.join(waiter)
})

/** 使用真实审计外键，按用例清理两条连接已经提交的记录。 */
export function postgresAuditLayer(url: string) {
  const actor: AuthenticatedUser = {
    id: randomUUID(),
    name: '审计并发测试',
    email: null,
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    dataScope: 'ALL',
    visibleDepartmentIds: [],
    roles: [],
  }
  const traceId = randomUUID()
  return Layer.mergeAll(
    AuditService.layerLive,
    Layer.succeed(CurrentActor, actor),
    Layer.succeed(CurrentRequestContext, {
      user: actor,
      traceId,
      ipAddress: null,
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: null,
    }),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* Effect.acquireRelease(
          db.use((d) =>
            d.insert(users).values({
              id: actor.id,
              username: actor.id.replaceAll('-', ''),
              name: actor.name,
              isSuperAdmin: true,
            }),
          ),
          () =>
            db
              .withTransaction(
                Effect.gen(function* () {
                  yield* db.use((d) => d.delete(auditLogs).where(eq(auditLogs.traceId, traceId)))
                  yield* db.use((d) => d.delete(users).where(eq(users.id, actor.id)))
                }),
              )
              .pipe(Effect.orDie),
        )
      }),
    ),
  ).pipe(Layer.provideMerge(DbService.layerPostgres(url, { max: 2 })))
}
