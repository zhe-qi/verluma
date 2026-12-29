import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { AuditService, type AuditLogInput } from '#infra/audit.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import type { MoveDictItemInput } from '@verluma/contract'
import { dictItems, dictTypes } from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import {
  createDictItem,
  getDictTypeById,
  getPublicDictByCode,
  listDictItems,
  moveDictItem,
  removeDictItem,
  removeDictType,
  updateDictItem,
  updateDictType,
} from './service.ts'

const actor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '测试管理员',
  departmentId: null,
  isSuperAdmin: true,
  isDisabled: false,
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

  it.effect('预置字典和枚举项不可停用、删除或改值，允许改名和扩展业务值', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          for (const [code, value] of [
            ['record_status', 'active'],
            ['data_scope', 'ALL'],
          ] as const) {
            const [parent] = yield* db.use((d) =>
              d.insert(dictTypes).values({ code, name: '预置字典' }).returning(),
            )
            const id = parent!.id
            const input = {
              dictTypeId: id,
              label: '初始值',
              status: 'active',
              sortOrder: 0,
              isDefault: false,
            } as const
            const item = yield* createDictItem({ ...input, value })
            assert.strictEqual(
              (yield* Effect.flip(updateDictType({ id, status: 'disabled' }))).code,
              'IMMUTABLE_RESOURCE',
            )
            assert.strictEqual((yield* Effect.flip(removeDictType(id))).code, 'IMMUTABLE_RESOURCE')
            assert.strictEqual(
              (yield* Effect.flip(updateDictItem({ id: item.id, value: 'other' }))).code,
              'IMMUTABLE_RESOURCE',
            )
            assert.strictEqual(
              (yield* Effect.flip(updateDictItem({ id: item.id, status: 'disabled' }))).code,
              'IMMUTABLE_RESOURCE',
            )
            assert.strictEqual(
              (yield* Effect.flip(removeDictItem(item.id))).code,
              'IMMUTABLE_RESOURCE',
            )
            assert.strictEqual(
              (yield* updateDictItem({ id: item.id, value, label: '自定义' })).label,
              '自定义',
            )
            const extra = yield* createDictItem({ ...input, value: 'pending' })
            yield* updateDictItem({ id: extra.id, status: 'disabled' })
            yield* removeDictItem(extra.id)
          }
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )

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
        Effect.provide(auditLayerStub(audits)),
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

  it.effect('以稳定的原有顺序跨第 50 项移动，公开读取即时生效，重复提交不写审计', () => {
    const audits: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [parent] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values({ code: 'MOVE_ORDER', name: '排序字典', isPublic: true })
              .returning(),
          )
          assert.isDefined(parent)
          const dictTypeId = parent!.id
          const rows = Array.from({ length: 55 }, (_, index) => ({
            dictTypeId,
            id: `0195b4e2-7c4d-7b3a-8a1c-${index.toString(16).padStart(12, '0')}`,
            value: `item-${index}`,
            label: `字典项 ${index}`,
            sortOrder: index < 50 ? 7 : 8,
            status: index === 50 ? ('disabled' as const) : ('active' as const),
          }))
          yield* db.use((d) => d.insert(dictItems).values(rows.toReversed()))
          const read = Effect.fnUntraced(function* () {
            const firstPage = yield* listDictItems({
              dictTypeId,
              page: 1,
              pageSize: 50,
              sortBy: 'sortOrder',
              sortOrder: 'asc',
            })
            const secondPage = yield* listDictItems({
              dictTypeId,
              page: 2,
              pageSize: 50,
              sortBy: 'sortOrder',
              sortOrder: 'asc',
            })
            return [...firstPage.items, ...secondPage.items]
          })
          assert.deepStrictEqual(
            (yield* read()).map((item) => item.id),
            rows.map((item) => item.id),
          )

          const first = rows[0]!
          const last = rows[54]!
          const move = moveDictItem({
            dictTypeId,
            id: last.id,
            targetId: first.id,
            placement: 'before',
          })
          assert.deepStrictEqual(yield* move, { moved: true })
          const moved = [last, ...rows.slice(0, -1)]
          const actual = yield* read()
          assert.deepStrictEqual(
            actual.map((item) => item.id),
            moved.map((item) => item.id),
          )
          assert.deepStrictEqual(
            actual.map((item) => item.sortOrder),
            moved.map((_, index) => index),
          )
          assert.deepStrictEqual(
            (yield* getPublicDictByCode(parent!.code)).items.map((item) => item.value),
            moved.filter((item) => item.status === 'active').map((item) => item.value),
          )
          assert.deepStrictEqual(yield* move, { moved: true })
          assert.deepStrictEqual(audits, [
            {
              resourceType: 'dict_item',
              action: 'dict:item-move',
              resourceId: last.id,
              beforeSnapshot: { id: last.id, dictTypeId, sortOrder: 8, position: 54 },
              afterSnapshot: {
                id: last.id,
                dictTypeId,
                sortOrder: 0,
                position: 0,
                targetId: first.id,
                placement: 'before',
              },
            },
          ])

          assert.deepStrictEqual(
            yield* moveDictItem({
              dictTypeId,
              id: last.id,
              targetId: rows[53]!.id,
              placement: 'after',
            }),
            { moved: true },
          )
          assert.deepStrictEqual(
            (yield* read()).map((item) => item.id),
            rows.map((item) => item.id),
          )

          const toPosition = (position: number) =>
            moveDictItem({ dictTypeId, id: first.id, position })
          yield* toPosition(51)
          yield* toPosition(51)
          assert.strictEqual((yield* read())[50]?.id, first.id)
          assert.lengthOf(audits, 3)
          assert.deepStrictEqual(audits.at(-1)?.afterSnapshot, {
            id: first.id,
            dictTypeId,
            sortOrder: 50,
            position: 50,
          })
          assert.strictEqual((yield* Effect.flip(toPosition(56))).code, 'NOT_FOUND')
          assert.lengthOf(audits, 3)
          assert.strictEqual((yield* read())[50]?.id, first.id)
          yield* toPosition(1)
          assert.deepStrictEqual(
            (yield* read()).map((item) => item.id),
            rows.map((item) => item.id),
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub(audits)),
      )
  })

  it.effect('移动拒绝跨字典和软删除项，审计写入失败时恢复原有排序', () => {
    const audits: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const [parent, other] = yield* db.use((d) =>
            d
              .insert(dictTypes)
              .values([
                { code: 'MOVE_SCOPED', name: '待排序字典', status: 'disabled' },
                { code: 'MOVE_OTHER', name: '其他字典' },
              ])
              .returning(),
          )
          assert.isDefined(parent)
          assert.isDefined(other)
          const dictTypeId = parent!.id
          const [source, target, deleted, foreign] = yield* db.use((d) =>
            d
              .insert(dictItems)
              .values([
                { dictTypeId, value: 'source', label: '来源', sortOrder: 10 },
                { dictTypeId, value: 'target', label: '参照', sortOrder: 20 },
                { dictTypeId, value: 'deleted', label: '已删除', deletedAt: now },
                { dictTypeId: other!.id, value: 'foreign', label: '其他字典项' },
              ])
              .returning(),
          )
          assert.isDefined(source)
          assert.isDefined(target)
          assert.isDefined(deleted)
          assert.isDefined(foreign)
          const input: MoveDictItemInput = {
            dictTypeId,
            id: source!.id,
            targetId: target!.id,
            placement: 'after',
          }
          for (const missing of [foreign!.id, deleted!.id]) {
            assert.propertyVal(
              yield* Effect.flip(moveDictItem({ ...input, id: missing })),
              'code',
              'NOT_FOUND',
            )
            assert.propertyVal(
              yield* Effect.flip(moveDictItem({ ...input, targetId: missing })),
              'code',
              'NOT_FOUND',
            )
          }

          const failed = yield* Effect.flip(
            moveDictItem(input).pipe(
              Effect.provideService(
                AuditService,
                AuditService.of({
                  record: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
                }),
              ),
            ),
          )
          assert.propertyVal(failed, 'code', 'INTERNAL_SERVER_ERROR')
          const read = listDictItems({
            dictTypeId,
            page: 1,
            pageSize: 50,
            sortBy: 'sortOrder',
            sortOrder: 'asc',
          })
          assert.deepStrictEqual(
            (yield* read).items.map(({ id, sortOrder }) => [id, sortOrder]),
            [
              [source!.id, 10],
              [target!.id, 20],
            ],
          )
          assert.isEmpty(audits)

          assert.deepStrictEqual(yield* moveDictItem(input), { moved: true })
          assert.deepStrictEqual(
            (yield* read).items.map((item) => item.id),
            [target!.id, source!.id],
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub(audits)),
      )
  })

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
      .pipe(Effect.provide(harness.dbLayer), Effect.provide(auditLayerStub())),
  )

  it.effect('更新与删除字典类型在事务内加行锁读取前值，只读查询保持无锁', () => {
    const audits: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [created] = yield* db.use((d) =>
            d.insert(dictTypes).values({ code: 'TYPE_WRITE_LOCK', name: '初始名称' }).returning(),
          )
          assert.isDefined(created)
          const dictTypeId = created!.id

          const recordedQueries: Array<{ readonly sql: string; readonly inTransaction: boolean }> =
            []
          const tracked = DbService.of({
            ...db,
            use: (run) =>
              Effect.gen(function* () {
                const inTransaction = (yield* CurrentTx) !== undefined
                return yield* db.use((d) => {
                  const query = run(d)
                  if ('toSQL' in query && typeof query.toSQL === 'function') {
                    recordedQueries.push({ sql: query.toSQL().sql, inTransaction })
                  }
                  return query
                })
              }),
          })

          // 1. 只读 getDictTypeById 不应加行锁
          const read = yield* getDictTypeById(dictTypeId).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.strictEqual(read.name, '初始名称')
          assert.isFalse(recordedQueries.some((q) => /\bfor\s+(?:no key )?update\b/i.test(q.sql)))

          // 2. updateDictType 在事务内用 FOR NO KEY UPDATE 锁定读取 before 并写入审计
          recordedQueries.length = 0
          const updated = yield* updateDictType({ id: dictTypeId, name: '变更后名称' }).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.strictEqual(updated.name, '变更后名称')
          assert.isTrue(
            recordedQueries.some(
              (q) =>
                q.inTransaction &&
                q.sql.includes('from "dict_types"') &&
                q.sql.includes('for no key update'),
            ),
          )

          // 3. removeDictType 在事务内用 FOR NO KEY UPDATE 锁定读取 before 并软删除
          recordedQueries.length = 0
          const removed = yield* removeDictType(dictTypeId).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.deepStrictEqual(removed, { id: dictTypeId, deleted: true })
          assert.isTrue(
            recordedQueries.some(
              (q) =>
                q.inTransaction &&
                q.sql.includes('from "dict_types"') &&
                q.sql.includes('for no key update'),
            ),
          )

          // 删除后只读/更新/删除均返回 NOT_FOUND
          assert.strictEqual((yield* Effect.flip(getDictTypeById(dictTypeId))).code, 'NOT_FOUND')
          assert.strictEqual(
            (yield* Effect.flip(updateDictType({ id: dictTypeId, name: '再改' }))).code,
            'NOT_FOUND',
          )
          assert.strictEqual((yield* Effect.flip(removeDictType(dictTypeId))).code, 'NOT_FOUND')

          assert.lengthOf(audits, 2)
          assert.strictEqual(audits[0]?.action, 'dict:update')
          assert.include(audits[0]?.beforeSnapshot, { name: '初始名称' })
          assert.include(audits[0]?.afterSnapshot, { name: '变更后名称' })
          assert.strictEqual(audits[1]?.action, 'dict:delete')
          assert.include(audits[1]?.beforeSnapshot, { name: '变更后名称' })
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub(audits)),
      )
  })
})
