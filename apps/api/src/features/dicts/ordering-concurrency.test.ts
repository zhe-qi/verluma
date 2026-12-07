import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { Deferred, Effect, Fiber } from 'effect'

import { type AuditLogInput } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { auditLayerStub } from '#testing/stubs/index'
import { dictItems, dictTypes } from '@verluma/db/schema'

import { listDictItems, moveDictItem, removeDictType, updateDictType } from './service.ts'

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
      Effect.provide(auditLayerStub()),
      Effect.provide(DbService.layerPostgres(pgUrl!)),
    )
  })

  it.effect('并发更新与删除字典类型等待行锁，保证审计快照链连续无断档', () => {
    const dictTypeId = randomUUID()
    const audits: AuditLogInput[] = []
    const actor: AuthenticatedUser = {
      id: randomUUID(),
      email: 'dict-audit-chain@example.test',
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
        db.use((client) =>
          client.insert(dictTypes).values({ id: dictTypeId, code: dictTypeId, name: '版本 A' }),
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
                  return yield* updateDictType({ id: dictTypeId, name: '版本 C' })
                }),
              ),
            )
            const waiterPid = yield* Deferred.await(pid)

            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* updateDictType({ id: dictTypeId, name: '版本 B' })
                yield* Deferred.succeed(startSecond, undefined)
                for (let attempt = 0; attempt < 100; attempt++) {
                  const [lock] = yield* db.executeRows<{ blocked: boolean }>(
                    sql`select pg_backend_pid() = any(pg_blocking_pids(${waiterPid})) as blocked`,
                  )
                  if (lock?.blocked) {
                    return
                  }
                  yield* db.executeRows(sql`select pg_sleep(0.01)`)
                }
                return yield* Effect.die(new Error('第二次更新未等待第一次更新的行锁'))
              }),
            )

            const finalDto = yield* Fiber.join(second)
            assert.strictEqual(finalDto.name, '版本 C')
            assert.lengthOf(audits, 2)
            assert.include(audits[0]?.beforeSnapshot, { name: '版本 A' })
            assert.include(audits[0]?.afterSnapshot, { name: '版本 B' })
            assert.include(audits[1]?.beforeSnapshot, { name: '版本 B' })
            assert.include(audits[1]?.afterSnapshot, { name: '版本 C' })

            // 再验证并发更新与软删除串行化：删除读取更新提交后的最新版本作为前值
            const startRemove = yield* Deferred.make<void>()
            const removePid = yield* Deferred.make<number>()
            const pendingRemove = yield* Effect.forkChild(
              db.withTransaction(
                Effect.gen(function* () {
                  const [row] = yield* db.executeRows<{ pid: number }>(
                    sql`select pg_backend_pid() as pid`,
                  )
                  yield* Deferred.succeed(removePid, row!.pid)
                  yield* Deferred.await(startRemove)
                  return yield* removeDictType(dictTypeId)
                }),
              ),
            )
            const removeWaiterPid = yield* Deferred.await(removePid)

            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* updateDictType({ id: dictTypeId, name: '版本 D' })
                yield* Deferred.succeed(startRemove, undefined)
                for (let attempt = 0; attempt < 100; attempt++) {
                  const [lock] = yield* db.executeRows<{ blocked: boolean }>(
                    sql`select pg_backend_pid() = any(pg_blocking_pids(${removeWaiterPid})) as blocked`,
                  )
                  if (lock?.blocked) {
                    return
                  }
                  yield* db.executeRows(sql`select pg_sleep(0.01)`)
                }
                return yield* Effect.die(new Error('并发删除未等待更新事务的行锁'))
              }),
            )

            assert.deepStrictEqual(yield* Fiber.join(pendingRemove), {
              id: dictTypeId,
              deleted: true,
            })
            assert.lengthOf(audits, 4)
            assert.include(audits[2]?.beforeSnapshot, { name: '版本 C' })
            assert.include(audits[2]?.afterSnapshot, { name: '版本 D' })
            assert.strictEqual(audits[3]?.action, 'dict:delete')
            assert.include(audits[3]?.beforeSnapshot, { name: '版本 D' })
          }),
        () =>
          db
            .use((client) => client.delete(dictTypes).where(eq(dictTypes.id, dictTypeId)))
            .pipe(Effect.orDie),
      )
    }).pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(auditLayerStub(audits)),
      Effect.provide(DbService.layerPostgres(pgUrl!)),
    )
  })
})
