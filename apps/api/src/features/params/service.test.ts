import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { params } from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import {
  createParam,
  getPublicStartupParams,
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
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

describe('系统参数 PATCH 行锁回归', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })

  it.effect('两类日志保留参数创建和更新均拒绝非法天数与类型', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          for (const key of ['sys.audit_log_retention_days', 'sys.login_log_retention_days']) {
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
            const error = yield* Effect.flip(updateParam({ id: param.id, valueType: 'string' }))
            assert.include(error, { code: 'INVALID_PARAM_VALUE', status: 422 })
          }
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(AuditService.layerStub()),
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
          yield* updateParam({ id: param!.id, isPublic: true, value: ' 新站名 ' })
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
          const error = yield* Effect.flip(updateParam({ id: param!.id, value: '   ' }))
          assert.propertyVal(error, 'code', 'INVALID_PARAM_VALUE')
          yield* updateParam({ id: param!.id, isPublic: false })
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
        Effect.provide(AuditService.layerStub()),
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
          const updated = yield* updateParam({ id: preset!.id, value: '7' })
          assert.strictEqual(updated.value, '7')
          const error = yield* Effect.flip(removeParam(preset!.id))
          assert.include(error, { code: 'IMMUTABLE_RESOURCE', status: 409 })
          assert.deepStrictEqual(yield* removeParam(custom!.id), { id: custom!.id, deleted: true })
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(AuditService.layerStub()),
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
          const bad = yield* Effect.exit(updateParam({ id: param!.id, valueType: 'number' })).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.isTrue(Exit.isFailure(bad))
          if (Exit.isFailure(bad)) {
            assert.propertyVal(Cause.squash(bad.cause), 'code', 'INVALID_PARAM_VALUE')
          }
          assert.deepStrictEqual(steps, ['lock'])
          const good = yield* updateParam({ id: param!.id, valueType: 'number', value: '42' }).pipe(
            Effect.provideService(DbService, tracked),
          )
          assert.strictEqual(good.valueType, 'number')
          assert.strictEqual(good.value, '42')
          assert.deepStrictEqual(steps, ['lock', 'lock', 'update'])
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(harness.dbLayer),
        Effect.provide(AuditService.layerStub()),
      ),
  )
})
