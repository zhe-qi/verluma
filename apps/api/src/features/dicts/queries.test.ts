import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterAll, beforeAll, vi } from 'vitest'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { dictTypes } from '@verluma/db/schema'

import { exactDictQuery } from './queries.ts'

describe('按编码核对字典类型', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(() => harness.close())

  it.effect('未命中排除近似编码、同名和软删记录，精确命中包含停用类型且仅需一次查询', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const code = 'order_status'
          const deletedAt = yield* currentInstant
          yield* db.use((d) =>
            d.insert(dictTypes).values([
              { code, name: '已删除类型', deletedAt },
              { code: 'ORDER_STATUS', name: code },
              ...Array.from({ length: 51 }, (_, i) => ({
                code: `${code}_${i}`,
                name: '订单状态',
              })),
            ]),
          )
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          assert.isNull(yield* exactDictQuery.execute({ code }))
          assert.lengthOf(query.mock.calls, 1)

          const [created] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({
                code,
                name: '订单状态',
                status: 'disabled',
                sortOrder: 100,
                description: '内部备注',
              })
              .returning({ id: dictTypes.id }),
          )
          assert.isDefined(created)
          query.mockClear()
          assert.deepEqual(yield* exactDictQuery.execute({ code }), {
            id: created!.id,
            code,
            name: '订单状态',
            status: 'disabled',
          })
          assert.lengthOf(query.mock.calls, 1)
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )
})
