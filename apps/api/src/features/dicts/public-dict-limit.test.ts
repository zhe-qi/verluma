import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { dictItems, dictTypes } from '@verluma/db/schema'

import { PUBLIC_DICT_MAX_BYTES, PUBLIC_DICT_MAX_ITEMS } from './repo.ts'
import { getPublicDictByCode } from './service.ts'

/** 与 repo 字节护栏同口径：条目序列化后的 UTF-8 字节数。 */
function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

describe('公开字典体积护栏', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })

  it.effect('条数上限内正常返回全部启用字典项', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({ code: 'PUBLIC_LIMIT_OK', name: '正常字典', isPublic: true })
              .returning(),
          )
          assert.isDefined(parent)
          yield* db.use((d) =>
            d.insert(dictItems).values(
              Array.from({ length: PUBLIC_DICT_MAX_ITEMS }, (_, index) => ({
                dictTypeId: parent!.id,
                value: `value_${index}`,
                label: `标签${index}`,
                sortOrder: index,
              })),
            ),
          )

          const dict = yield* getPublicDictByCode('PUBLIC_LIMIT_OK')
          assert.strictEqual(dict.code, 'PUBLIC_LIMIT_OK')
          assert.lengthOf(dict.items, PUBLIC_DICT_MAX_ITEMS)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('启用字典项超过条数上限时按 422 拒绝，而不是把全量字典项发往匿名入口', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({ code: 'PUBLIC_LIMIT_EXCEEDED', name: '超限字典', isPublic: true })
              .returning(),
          )
          assert.isDefined(parent)
          yield* db.use((d) =>
            d.insert(dictItems).values(
              Array.from({ length: PUBLIC_DICT_MAX_ITEMS + 1 }, (_, index) => ({
                dictTypeId: parent!.id,
                value: `value_${index}`,
                label: `标签${index}`,
                sortOrder: index,
              })),
            ),
          )

          const error = yield* getPublicDictByCode('PUBLIC_LIMIT_EXCEEDED').pipe(Effect.flip)
          assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
          assert.strictEqual(error.status, 422)
          assert.include(error.message, `${PUBLIC_DICT_MAX_ITEMS} 条上限`)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('单条扩展 JSON 撑爆字节预算时同样按 422 拒绝', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({ code: 'PUBLIC_LIMIT_BYTES', name: '超大字典', isPublic: true })
              .returning(),
          )
          assert.isDefined(parent)
          // 两条记录远低于条数上限，仅靠字节护栏拦截
          const blob = 'x'.repeat(Math.ceil(PUBLIC_DICT_MAX_BYTES / 2) + 1024)
          yield* db.use((d) =>
            d.insert(dictItems).values([
              { dictTypeId: parent!.id, value: 'huge_a', label: '超大项 A', extra: { blob } },
              { dictTypeId: parent!.id, value: 'huge_b', label: '超大项 B', extra: { blob } },
            ]),
          )

          const error = yield* getPublicDictByCode('PUBLIC_LIMIT_BYTES').pipe(Effect.flip)
          assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
          assert.include(error.message, `${PUBLIC_DICT_MAX_BYTES} 字节上限`)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('预算内的扩展 JSON 不影响正常读取', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({ code: 'PUBLIC_LIMIT_SMALL', name: '紧凑字典', isPublic: true })
              .returning(),
          )
          assert.isDefined(parent)
          const extra = { marker: 'ok' }
          yield* db.use((d) =>
            d
              .insert(dictItems)
              .values({ dictTypeId: parent!.id, value: 'small', label: '小项', extra }),
          )

          const dict = yield* getPublicDictByCode('PUBLIC_LIMIT_SMALL')
          assert.deepStrictEqual(dict.items, [
            { value: 'small', label: '小项', sortOrder: 0, isDefault: false, extra },
          ])
          // 护栏按 UTF-8 字节生效，正常字典项远低于预算
          assert.isBelow(utf8Bytes(dict.items), PUBLIC_DICT_MAX_BYTES)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )
})
