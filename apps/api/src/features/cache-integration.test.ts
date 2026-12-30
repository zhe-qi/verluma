import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { InboxService } from '#infra/inbox.layer'
import { NULL_CACHE_VALUE, RedisService } from '#infra/redis.layer'
import { currentInstant } from '#shared/current-instant'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub } from '#testing/stubs/index'
import { SITE_NAME_PARAM_KEY } from '@verluma/contract'
import { auditLogs, dictTypes, params } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { getDashboardAuditStats } from './dashboard/service.ts'
import {
  createDictItem,
  createDictType,
  getPublicDictByCode,
  removeDictType,
  updateDictItem,
} from './dicts/service.ts'
import { createNotice, getNoticeById, publishNotice, revokeNotice } from './notices/service.ts'
import {
  getUnreadSummary,
  markAllMyNotificationsRead,
  markMyNoticeRead,
} from './notifications/service.ts'
import {
  createParam,
  getClientParamByKey,
  getParam,
  getParamByKey,
  getPublicStartupParams,
  listPublicParams,
  removeParam,
  updateParam,
} from './params/service.ts'

const adminActor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '测试超管',
  departmentId: null,
  isSuperAdmin: true,
  isDisabled: false,
  roles: [],
}

const normalActor: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  email: 'member@verluma.dev',
  name: '普通用户',
  departmentId: null,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: SEED_IDS.roleMember,
      code: 'member',
      permissions: ['audit:read'],
      dataScope: 'SELF_ONLY',
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
}

describe('业务只读 Redis 缓存与失效集成测试', () => {
  let harness: PgliteTestHarness

  // 每例独立提交并释放数据库，避免用未提交数据预热共享缓存。
  beforeEach(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterEach(async () => {
    await harness.close()
  })

  it.effect('字典公开读取命中 Redis 缓存、防空穿透并在变更提交后失效', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const db = yield* DbService

      // 1. 不存在的字典写入空值防穿透占位
      const missingErr = yield* getPublicDictByCode('NON_EXISTENT_DICT').pipe(Effect.flip)
      assert.strictEqual(missingErr.code, 'NOT_FOUND')
      assert.strictEqual(yield* redis.get('cache:dict:public:NON_EXISTENT_DICT'), NULL_CACHE_VALUE)

      // 2. 创建公开字典后应清理同 code 的空值缓存并可读取
      const createdType = yield* createDictType({
        code: 'NON_EXISTENT_DICT',
        name: '测试缓存字典',
        isPublic: true,
        status: 'active',
        sortOrder: 1,
      })
      assert.isNull(yield* redis.get('cache:dict:public:NON_EXISTENT_DICT'))

      const item = yield* createDictItem({
        dictTypeId: createdType.id,
        value: 'v1',
        label: '初始标签',
        status: 'active',
        sortOrder: 1,
        isDefault: true,
      })

      const firstRead = yield* getPublicDictByCode(createdType.code)
      assert.strictEqual(firstRead.items[0]?.label, '初始标签')
      assert.isNotNull(yield* redis.get(`cache:dict:public:${createdType.code}`))

      // 3. 绕过 service 直接改库时应命中缓存旧值，证明确实走了 Redis
      yield* db.use((d) =>
        d.update(dictTypes).set({ name: 'DB直接修改名' }).where(eq(dictTypes.id, createdType.id)),
      )
      const cachedRead = yield* getPublicDictByCode(createdType.code)
      assert.strictEqual(cachedRead.name, '测试缓存字典')

      // 4. 通过 service 修改字典项并提交后缓存自动失效，读取到最新值
      yield* updateDictItem({ id: item.id, label: '更新后标签' })
      assert.isNull(yield* redis.get(`cache:dict:public:${createdType.code}`))

      const refreshedRead = yield* getPublicDictByCode(createdType.code)
      assert.strictEqual(refreshedRead.items[0]?.label, '更新后标签')

      // 5. 删除字典后再次读取返回 NOT_FOUND 且缓存失效
      yield* removeDictType(createdType.id)
      const afterRemoveErr = yield* getPublicDictByCode(createdType.code).pipe(Effect.flip)
      assert.strictEqual(afterRemoveErr.code, 'NOT_FOUND')
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          auditLayerStub(),
          redisLayerStub(),
          Layer.succeed(CurrentActor, adminActor),
        ),
      ),
    ),
  )

  it.effect('全局参数读取命中 Redis 缓存并在增删改提交后失效', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const db = yield* DbService

      // 1. 启动参数与公开列表写入缓存
      const startup = yield* getPublicStartupParams()
      assert.isNotNull(yield* redis.get('cache:param:startup'))
      assert.isString(startup.siteName)

      yield* listPublicParams()
      assert.isNotNull(yield* redis.get('cache:param:public-list'))

      // 2. 创建私有参数：getClientParamByKey 应写空值缓存且报错，getParamByKey 可命中
      const secretParam = yield* createParam({
        key: 'app.cache_test_secret',
        name: '私有缓存测试参数',
        value: 'v1',
        valueType: 'string',
        isPublic: false,
        isReadonly: false,
      })

      const secretErr = yield* getClientParamByKey(secretParam.key).pipe(Effect.flip)
      assert.strictEqual(secretErr.code, 'NOT_FOUND')
      assert.strictEqual(
        yield* redis.get(`cache:param:public:${secretParam.key}`),
        NULL_CACHE_VALUE,
      )

      const loaded = yield* getParamByKey(secretParam.key)
      assert.strictEqual(loaded.value, 'v1')
      assert.isNotNull(yield* redis.get(`cache:param:key:${secretParam.key}`))

      // 3. 直接改库验证命中缓存，updateParam 提交后应失效并读到新值
      yield* db.use((d) =>
        d.update(params).set({ value: 'db-direct' }).where(eq(params.id, secretParam.id)),
      )
      assert.strictEqual((yield* getParamByKey(secretParam.key)).value, 'v1')
      // lock = true 必须绕过缓存直查数据库
      const direct = yield* getParam({ key: secretParam.key }, true)
      assert.strictEqual(direct.value, 'db-direct')

      const changed = yield* updateParam({
        id: secretParam.id,
        expectedUpdatedAt: direct.updatedAt,
        value: 'v2',
        isPublic: true,
      })
      assert.isNull(yield* redis.get(`cache:param:key:${secretParam.key}`))
      assert.isNull(yield* redis.get(`cache:param:public:${secretParam.key}`))
      assert.isNull(yield* redis.get('cache:param:public-list'))

      const clientVal = yield* getClientParamByKey(secretParam.key)
      assert.strictEqual(clientVal.value, 'v2')

      // 模拟按前缀清理达到上限，撤销公开后，完整列表和游标页都不能再返回该值。
      const page = { limit: 1, cursor: 'app.a' }
      yield* listPublicParams()
      assert.equal((yield* listPublicParams(page)).items[0]?.key, secretParam.key)
      yield* updateParam({
        id: secretParam.id,
        expectedUpdatedAt: changed.updatedAt,
        isPublic: false,
      }).pipe(
        Effect.provideService(RedisService, {
          ...redis,
          unlinkByPrefix: (prefix) => redis.unlinkByPrefix(prefix, 1),
        }),
      )
      for (const input of [{}, page]) {
        const { items } = yield* listPublicParams(input)
        assert.isFalse(items.some((item) => item.key === secretParam.key))
      }

      // 4. 更新站点名称时同时失效 startup 缓存
      const siteParam = yield* getParamByKey(SITE_NAME_PARAM_KEY)
      yield* updateParam({
        id: siteParam.id,
        expectedUpdatedAt: siteParam.updatedAt,
        value: '缓存新站名',
      })
      assert.isNull(yield* redis.get('cache:param:startup'))
      assert.strictEqual((yield* getPublicStartupParams()).siteName, '缓存新站名')

      // 5. 删除参数后缓存失效
      yield* removeParam(secretParam.id)
      assert.isNull(yield* redis.get(`cache:param:key:${secretParam.key}`))
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          auditLayerStub(),
          redisLayerStub(),
          Layer.succeed(CurrentActor, adminActor),
        ),
      ),
    ),
  )

  it.effect('未读汇总缓存按用户隔离并在已读、投递站内信、发布/撤回公告后失效', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const inbox = yield* InboxService

      // 1. 首次查询写入用户维度的未读缓存
      const initial = yield* getUnreadSummary()
      const cacheKey = `cache:notifications:unread:${adminActor.id}`
      assert.isNotNull(yield* redis.get(cacheKey))

      // 2. 通过 InboxService 投递站内信，提交后应失效对应用户未读缓存
      yield* inbox.deliver({
        recipientId: adminActor.id,
        category: 'system',
        title: '缓存测试站内信',
        content: '内容',
      })
      assert.isNull(yield* redis.get(cacheKey))

      const afterDeliver = yield* getUnreadSummary()
      assert.strictEqual(afterDeliver.personalUnreadCount, initial.personalUnreadCount + 1)
      assert.isNotNull(yield* redis.get(cacheKey))

      // 3. 全部标记已读后缓存失效
      yield* markAllMyNotificationsRead()
      assert.isNull(yield* redis.get(cacheKey))
      assert.strictEqual((yield* getUnreadSummary()).personalUnreadCount, 0)

      // 4. 公告版本变化后，即使个人缓存仍在，也要读取新计数
      const notice = yield* createNotice({
        title: '缓存测试公告',
        content: '公告正文',
        noticeType: 'announcement',
        targetScope: 'all',
        targetDepartmentIds: [],
        targetRoleIds: [],
        isPinned: false,
        publishNow: false,
      })
      yield* publishNotice(notice.id, (yield* getNoticeById(notice.id)).version)
      assert.isNotNull(yield* redis.get(cacheKey))

      const afterPublish = yield* getUnreadSummary()
      assert.strictEqual(afterPublish.noticeUnreadCount, initial.noticeUnreadCount + 1)

      // 5. 标记公告已读或撤回公告均失效缓存
      yield* markMyNoticeRead(notice.id)
      assert.isNull(yield* redis.get(cacheKey))
      assert.strictEqual((yield* getUnreadSummary()).noticeUnreadCount, initial.noticeUnreadCount)

      yield* revokeNotice(notice.id)
      assert.strictEqual((yield* getUnreadSummary()).noticeUnreadCount, initial.noticeUnreadCount)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          auditLayerStub(),
          redisLayerStub(),
          AuthzService.layer,
          InboxService.layerLive.pipe(Layer.provide(harness.dbLayer)),
          Layer.succeed(CurrentActor, adminActor),
        ),
      ),
    ),
  )

  it.effect('看板审计统计按时间范围与数据范围隔离缓存', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const db = yield* DbService
      const now = yield* currentInstant

      yield* db.use((d) =>
        d.insert(auditLogs).values({
          actorId: normalActor.id,
          actorName: normalActor.name,
          action: 'user:login',
          resourceType: 'session',
          traceId: randomUUID(),
          createdAt: now,
        }),
      )

      const adminStats = yield* getDashboardAuditStats({ range: '7d' }).pipe(
        Effect.provideService(CurrentActor, adminActor),
      )
      const selfStats = yield* getDashboardAuditStats({ range: '7d' }).pipe(
        Effect.provideService(CurrentActor, normalActor),
      )

      assert.isNotNull(yield* redis.get('cache:dashboard:audit:v1:7d:all'))
      assert.isNotNull(yield* redis.get(`cache:dashboard:audit:v1:7d:self:${normalActor.id}`))
      assert.isAtLeast(adminStats.recentActivities.length, selfStats.recentActivities.length)

      // 直接往 DB 插入新审计日志，15 秒内仍命中缓存
      yield* db.use((d) =>
        d.insert(auditLogs).values({
          actorId: normalActor.id,
          actorName: normalActor.name,
          action: 'user:logout',
          resourceType: 'session',
          traceId: randomUUID(),
          createdAt: now,
        }),
      )
      const cachedSelfStats = yield* getDashboardAuditStats({ range: '7d' }).pipe(
        Effect.provideService(CurrentActor, normalActor),
      )
      assert.strictEqual(cachedSelfStats.recentActivities.length, selfStats.recentActivities.length)
    }).pipe(Effect.provide(Layer.mergeAll(harness.dbLayer, redisLayerStub()))),
  )
})
