import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { AuditService, type AuditLogInput } from '#infra/audit.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { dictItems, dictTypes } from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import { createDictItem, getPublicDictByCode, removeDictItem, updateDictItem } from './service.ts'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '测试管理员',
  departmentId: null,
  isSuperAdmin: true,
  isDisabled: false,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

describe('字典可见性与子项写入回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })

  it.effect('字典项增改删审计保留固定字段，响应仍保留扩展数据', () => {
    const audits: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d.insert(dictTypes).values({ code: 'AUDIT_FIELDS', name: '审计字典' }).returning(),
          )
          assert.isDefined(parent)
          const extra = { nested: { marker: '扩展数据' } }
          const item = yield* createDictItem({
            dictTypeId: parent!.id,
            value: 'marker',
            label: '初始值',
            status: 'active',
            sortOrder: 0,
            isDefault: false,
            extra,
          })
          assert.deepStrictEqual(item.extra, extra)
          const updated = yield* updateDictItem({ id: item.id, label: '已修改' })
          assert.deepStrictEqual(updated.extra, extra)
          yield* removeDictItem(item.id)
          const snapshots = audits.flatMap(({ beforeSnapshot, afterSnapshot }) =>
            [beforeSnapshot, afterSnapshot].filter(
              (snapshot) => snapshot !== undefined && snapshot !== null,
            ),
          )
          assert.lengthOf(snapshots, 4)
          for (const snapshot of snapshots) {
            assert.include(snapshot, { id: item.id, dictCode: parent!.code })
            assert.notProperty(snapshot, 'extra')
          }
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(AuditService.layerStub(audits)),
      )
  })

  it.effect('公开字典从一个 SQL 快照读取父子，且保留空字典', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({
                code: 'PUBLIC_SNAPSHOT',
                name: '公开字典',
                isPublic: true,
              })
              .returning(),
          )
          assert.isDefined(parent)
          const statements: string[] = []
          const tracked = DbService.of({
            ...db,
            use: (run) =>
              db.use((d) => {
                const query = run(d)
                if ('toSQL' in query && typeof query.toSQL === 'function') {
                  statements.push(query.toSQL().sql)
                }
                return query
              }),
          })
          const read = getPublicDictByCode(parent!.code).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.isEmpty((yield* read).items)
          yield* db.use((d) =>
            d.insert(dictItems).values([
              { dictTypeId: parent!.id, value: 'shown', label: '启用' },
              { dictTypeId: parent!.id, value: 'hidden', label: '停用', status: 'disabled' },
            ]),
          )
          assert.deepStrictEqual(
            (yield* read).items.map((item) => item.value),
            ['shown'],
          )
          assert.lengthOf(statements, 2)
          for (const statement of statements) {
            assert.include(statement, 'left join "dict_items"')
          }
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('新建字典项时在事务内共享锁住启用父记录，停用父记录拒绝写入', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [active, disabled] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values([
                { code: 'ACTIVE_PARENT', name: '启用字典' },
                { code: 'DISABLED_PARENT', name: '停用字典', status: 'disabled' },
              ])
              .returning(),
          )
          assert.isDefined(active)
          assert.isDefined(disabled)
          const locks: boolean[] = []
          const tracked = DbService.of({
            ...db,
            use: (run) =>
              Effect.gen(function* () {
                const inTransaction = (yield* CurrentTx) !== undefined
                return yield* db.use((d) => {
                  const query = run(d)
                  if (
                    'toSQL' in query &&
                    typeof query.toSQL === 'function' &&
                    query.toSQL().sql.includes('for share')
                  ) {
                    locks.push(inTransaction)
                  }
                  return query
                })
              }),
          })
          const create = (dictTypeId: string) =>
            createDictItem({
              dictTypeId,
              value: 'child',
              label: '新子项',
              status: 'active',
              sortOrder: 0,
              isDefault: false,
            }).pipe(
              Effect.provideService(DbService, tracked),
              Effect.provideService(CurrentActor, actor),
            )
          assert.strictEqual((yield* create(active!.id)).dictTypeId, active!.id)
          const denied = yield* Effect.exit(create(disabled!.id))
          assert.isTrue(Exit.isFailure(denied))
          if (Exit.isFailure(denied)) {
            assert.propertyVal(Cause.squash(denied.cause), 'code', 'NOT_FOUND')
          }
          assert.deepStrictEqual(locks, [true, true])
          const items = yield* db.use((d) => d.select().from(dictItems))
          assert.deepStrictEqual(
            items.map((item) => item.dictTypeId),
            [active!.id],
          )
        }),
      )
      .pipe(Effect.provide(harness.dbLayer), Effect.provide(AuditService.layerStub())),
  )
})
