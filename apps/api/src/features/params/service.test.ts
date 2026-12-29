import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Cause, Effect, Exit } from 'effect'
import { beforeAll, vi } from 'vitest'

import { CurrentTx, DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { UpdateParamInputSchema } from '@verluma/contract'
import { params } from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import { AI_CONVERSATION_RETENTION_DAYS_KEY } from './logic.ts'
import {
  createParam,
  getPublicStartupParams,
  listParams,
  listParamsCursor,
  listPublicParams,
  removeParam,
  updateParam,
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

describe('系统参数 PATCH 行锁回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })

  it.effect('同一微秒的游标按 id 破同值，双向翻页保持筛选和首尾边界', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const moment = Temporal.Instant.from('2026-12-01T00:00:00.000123Z')
          const rows = ['c', 'a', 'b'].map((name, index) => ({
            id: '0195b4e2-0000-7000-8000-00000000000' + index,
            key: 'cursor.' + name,
            name,
            value: name,
            createdAt: index === 2 ? moment.add({ microseconds: 1 }) : moment,
          }))
          yield* db.use((d) =>
            d
              .insert(params)
              .values([
                ...rows,
                { key: 'cursor.n', name: 'n', value: '1', valueType: 'number' },
                { key: 'other', name: 'other', value: 'ignored' },
              ]),
          )
          for (const sortBy of ['key', 'createdAt'] as const) {
            for (const sortOrder of ['asc', 'desc'] as const) {
              const input = {
                sortBy,
                sortOrder,
                limit: 1,
                valueType: 'string',
                keyword: 'cursor',
              } as const
              const ordered = sortBy === 'key' ? ['a', 'b', 'c'] : ['c', 'a', 'b']
              const expected = sortOrder === 'asc' ? ordered : ordered.toReversed()
              let cursor: string | undefined
              for (const [i, name] of expected.entries()) {
                const page = yield* listParamsCursor({ ...input, cursor })
                assert.deepEqual(
                  page.items.map((item) => item.name),
                  [name],
                )
                assert.strictEqual(page.hasMore, i < 2)
                assert.strictEqual(page.nextCursor === null, i === 2)
                cursor = page.nextCursor ?? undefined
              }
            }
          }
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('有数据和首空页各查一次，仅越界时追加同范围计数', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(params).values([
              { key: 'data.first', name: 'first', value: '1' },
              { key: 'other', name: 'other', value: '2' },
            ]),
          )
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          for (const [keyword, page, total, calls] of [
            ['data', 1, 1, 1],
            ['absent', 1, 0, 1],
            ['data', 2, 1, 2],
          ] as const) {
            query.mockClear()
            const result = yield* listParams({
              keyword,
              page,
              pageSize: 1,
              sortBy: 'key',
              sortOrder: 'asc',
            })
            assert.strictEqual(result.pagination.total, total)
            assert.lengthOf(result.items, page === 1 ? total : 0)
            assert.lengthOf(query.mock.calls, calls)
          }
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('日志与 AI 会话保留参数创建和更新均拒绝非法天数与类型', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          for (const key of [
            'sys.audit_log_retention_days',
            'sys.login_log_retention_days',
            AI_CONVERSATION_RETENTION_DAYS_KEY,
          ]) {
            const input = {
              key,
              name: '保留天数',
              isPublic: false,
              isReadonly: false,
              valueType: 'number',
            } as const
            for (const value of ['365.0', '1e3', '0', '6', '3651']) {
              const error = yield* Effect.flip(createParam({ ...input, value }))
              assert.include(error, { code: 'INVALID_PARAM_VALUE', status: 422 })
            }
            const param = yield* createParam({ ...input, value: '365' })
            const error = yield* Effect.flip(
              updateParam({
                id: param.id,
                expectedUpdatedAt: param.updatedAt,
                valueType: 'string',
              }),
            )
            assert.include(error, { code: 'INVALID_PARAM_VALUE', status: 422 })
            const invalid = yield* Effect.flip(
              updateParam({ id: param.id, expectedUpdatedAt: param.updatedAt, value: '1e3' }),
            )
            assert.include(invalid, { code: 'INVALID_PARAM_VALUE', status: 422 })
            const db = yield* DbService
            const [saved] = yield* db.use((d) =>
              d.select().from(params).where(eq(params.id, param.id)),
            )
            assert.include(saved, { value: '365', valueType: 'number' })
          }
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )

  it.effect('启动接口只公开有效站名，保存后立即读取新值', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          assert.deepEqual(yield* getPublicStartupParams(), { siteName: null })
          const [param] = yield* db.use((d) =>
            d
              .insert(params)
              .values({
                key: 'sys.site_name',
                name: '平台名称',
                value: '内部站名',
                valueType: 'string',
                isPublic: false,
              })
              .returning(),
          )
          assert.isDefined(param)
          assert.deepEqual(yield* getPublicStartupParams(), { siteName: null })
          const saved = yield* updateParam({
            id: param!.id,
            expectedUpdatedAt: param!.updatedAt.toString(),
            isPublic: true,
            value: ' 新站名 ',
          })
          assert.deepEqual(yield* getPublicStartupParams(), { siteName: '新站名' })
          assert.include(
            (yield* listPublicParams()).items.map((item) => item.key),
            'sys.site_name',
          )
          yield* db.use((d) =>
            d.insert(params).values({
              key: 'app.title',
              name: '应用标题',
              value: '首页',
              isPublic: true,
            }),
          )
          const first = yield* listPublicParams({ limit: 1 })
          assert.equal(first.nextCursor, 'app.title')
          const next = yield* listPublicParams({ limit: 1, cursor: first.nextCursor })
          assert.deepEqual(
            next.items.map((item) => item.key),
            ['sys.site_name'],
          )
          assert.isUndefined(next.nextCursor)
          const error = yield* Effect.flip(
            updateParam({ id: param!.id, expectedUpdatedAt: saved.updatedAt, value: '   ' }),
          )
          assert.propertyVal(error, 'code', 'INVALID_PARAM_VALUE')
          yield* updateParam({ id: param!.id, expectedUpdatedAt: saved.updatedAt, isPublic: false })
          assert.notInclude(
            (yield* listPublicParams()).items.map((item) => item.key),
            'sys.site_name',
          )
          assert.deepEqual(yield* getPublicStartupParams(), { siteName: null })
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )

  it.effect('关键预置参数可以调值，删除返回 409，普通参数仍可删除', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [preset, custom] = yield* db.use((d) =>
            d
              .insert(params)
              .values([
                {
                  key: 'sys.login_max_failures',
                  name: '登录锁定阈值',
                  value: '5',
                  valueType: 'number',
                },
                { key: 'custom.limit', name: '自定义阈值', value: '5', valueType: 'number' },
              ])
              .returning(),
          )
          assert.isDefined(preset)
          assert.isDefined(custom)
          const updated = yield* updateParam({
            id: preset!.id,
            expectedUpdatedAt: preset!.updatedAt.toString(),
            value: '7',
          })
          assert.strictEqual(updated.value, '7')
          const error = yield* Effect.flip(removeParam(preset!.id))
          assert.include(error, { code: 'IMMUTABLE_RESOURCE', status: 409 })
          assert.deepStrictEqual(yield* removeParam(custom!.id), { id: custom!.id, deleted: true })
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )

  it.effect('更新必须附带修订时间，旧修订重试不得覆盖刚刚保存的值', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [original] = yield* db.use((d) =>
            d
              .insert(params)
              .values({ key: 'patch.revision', name: '版本', value: '旧值' })
              .returning(),
          )
          const target = { id: original!.id, expectedUpdatedAt: original!.updatedAt.toString() }
          assert.isFalse(UpdateParamInputSchema.safeParse(target).success)
          const form = { id: target.id, value: original!.value, description: '乙只改说明' }
          assert.isFalse(UpdateParamInputSchema.safeParse(form).success)
          const saved = yield* updateParam(
            UpdateParamInputSchema.parse({ ...target, value: '用户确认' }),
          )
          const stale = yield* Effect.flip(
            updateParam(UpdateParamInputSchema.parse({ ...target, ...form })),
          )
          assert.include(stale, { code: 'CONFLICT', status: 409 })
          assert.notEqual(saved.updatedAt, target.expectedUpdatedAt)
          const [current] = yield* db.use((d) =>
            d.select().from(params).where(eq(params.id, target.id)),
          )
          assert.equal(current?.value, '用户确认')
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )

  it.effect('值与类型在持有行锁后合并校验，仅有效组合可更新', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const [param] = yield* db.use((d) =>
            d
              .insert(params)
              .values({
                key: 'patch.lock',
                name: '参数合并测试',
                value: 'true',
                valueType: 'boolean',
              })
              .returning(),
          )
          assert.isDefined(param)
          const steps: string[] = []
          const tracked = DbService.of({
            ...db,
            use: (run) =>
              Effect.gen(function* () {
                const tx = yield* CurrentTx
                return yield* db.use((d) => {
                  const query = run(d)
                  if ('toSQL' in query && typeof query.toSQL === 'function') {
                    const statement: string = query.toSQL().sql
                    if (statement.includes('for update') && tx) {
                      steps.push('lock')
                    } else if (statement.startsWith('update "params"')) {
                      steps.push('update')
                    }
                  }
                  return query
                })
              }),
          })
          const bad = yield* Effect.exit(
            updateParam({
              id: param!.id,
              expectedUpdatedAt: param!.updatedAt.toString(),
              valueType: 'number',
            }),
          ).pipe(Effect.provideService(DbService, tracked))
          assert.isTrue(Exit.isFailure(bad))
          if (Exit.isFailure(bad)) {
            assert.propertyVal(Cause.squash(bad.cause), 'code', 'INVALID_PARAM_VALUE')
          }
          assert.deepStrictEqual(steps, ['lock'])
          const good = yield* updateParam({
            id: param!.id,
            expectedUpdatedAt: param!.updatedAt.toString(),
            valueType: 'number',
            value: '42',
          }).pipe(Effect.provideService(DbService, tracked))
          assert.strictEqual(good.valueType, 'number')
          assert.strictEqual(good.value, '42')
          assert.deepStrictEqual(steps, ['lock', 'lock', 'update'])
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(auditLayerStub()),
      ),
  )
})
