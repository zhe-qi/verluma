import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it as effectIt } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { SessionStoreService } from '#infra/session-store'
import { StorageService } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'
import { appError, type AppError } from '#shared/errors'
import { hashPasswordEffect } from '#shared/password'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub, storageLayerStub } from '#testing/stubs/index'
import { ALL_PERMISSIONS, createAuthzEvaluator, loadDefaultAuthzBundle } from '@verluma/authz'
import { instantToDate } from '@verluma/db/columns'
import { accounts, storageDeleteQueue, users, verifications } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import {
  changePassword,
  getAuthMe,
  listOwnSessions,
  presignAvatarUpload,
  revokeOwnOtherSessions,
  revokeOwnSession,
  updateProfile,
} from './service.ts'

const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
const MEMBER_USER_ID = '0195b4e2-0000-7000-8000-000000000202'
const MISSING_USER_ID = '0195b4e2-0000-7000-8000-000000009999'

function makeActor(userId: string): AuthenticatedUser {
  return {
    id: userId,
    email: 'member@verluma.dev',
    name: '研发成员',
    departmentId: null,
    isSuperAdmin: false,
    isDisabled: false,
    roles: [],
  }
}

function makeRequestContext(userId: string): RequestContext {
  return {
    traceId: 'trace-auth-me-test',
    ipAddress: '127.0.0.1',
    userAgent: 'vitest',
    authMode: 'cookie',
    sessionId: '0195b4e2-0000-7000-8000-000000009001',
    user: makeActor(userId),
  }
}

function extractErrorCode<A>(exit: Exit.Exit<A, AppError>): string | null {
  if (Exit.isSuccess(exit)) {
    return null
  }
  return (Cause.squash(exit.cause) as AppError).code
}

describe('auth.me 档案读取与缺失主体拦截', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  it('数据库中存在该用户时返回真实的数据库档案与 createdAt，并由 Cedar 统一求值权限清单', async () => {
    const actor: AuthenticatedUser = {
      ...makeActor(MEMBER_USER_ID),
      roles: [
        {
          id: '0195b4e2-0000-7000-8000-000000000103',
          code: 'member',
          dataScope: 'SELF_ONLY',
          scopeOverrides: [],
          customDepartmentIds: [],
          permissions: ['dict:read', 'resource:read'],
        },
      ],
    }
    const result = await Effect.runPromise(
      getAuthMe().pipe(
        Effect.provideService(CurrentRequestContext, {
          ...makeRequestContext(MEMBER_USER_ID),
          user: actor,
        }),
        Effect.provideService(CurrentActor, actor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
    )

    expect(result.user.id).toBe(MEMBER_USER_ID)
    expect(result.user.email).toBe('member@verluma.dev')
    expect(result.user.name).toBe('研发成员')
    expect(result.user.status).toBe('active')
    expect(result.permissions).toEqual(['dict:read', 'resource:read'])
    expect(Temporal.Instant.from(result.user.createdAt)).toBeDefined()
  })

  it('auth.me 经 Cedar 求值：超管自动获得全量权限点，且受 forbid 策略拦截的动作会同步从权限清单剔除', async () => {
    const superAdminActor: AuthenticatedUser = {
      ...makeActor(MEMBER_USER_ID),
      isSuperAdmin: true,
      roles: [],
    }

    const fullResult = await Effect.runPromise(
      getAuthMe().pipe(
        Effect.provideService(CurrentActor, superAdminActor),
        Effect.provide(Layer.merge(harness.dbLayer, AuthzService.layer)),
      ),
    )
    expect(fullResult.permissions).toEqual([...ALL_PERMISSIONS])

    const defaultBundle = await loadDefaultAuthzBundle()
    const restrictedEvaluator = createAuthzEvaluator({
      ...defaultBundle,
      staticPolicies: {
        ...defaultBundle.staticPolicies,
        forbid_param_write:
          'forbid (principal, action == Verluma::Action::"param:write", resource);',
      },
    })
    const restrictedAuthzLayer = Layer.succeed(
      AuthzService,
      AuthzService.of({
        evaluate: (input) => Effect.sync(() => restrictedEvaluator.isAuthorized(input)),
        authorize: () => Effect.void,
        evaluateAllowedActions: (...args) =>
          Effect.sync(() => restrictedEvaluator.evaluateAllowedActions(...args)),
        validateTemplateLinks: restrictedEvaluator.validateTemplateLinks,
        invalidatePolicyCache: () => Effect.succeed(0),
        invalidateUserCache: () => Effect.succeed(0),
      }),
    )

    const restrictedResult = await Effect.runPromise(
      getAuthMe().pipe(
        Effect.provideService(CurrentActor, superAdminActor),
        Effect.provide(Layer.merge(harness.dbLayer, restrictedAuthzLayer)),
      ),
    )
    expect(restrictedResult.permissions).not.toContain('param:write')
    expect(restrictedResult.permissions).toContain('param:read')
    expect(restrictedResult.permissions.length).toBe(ALL_PERMISSIONS.length - 1)
  })

  effectIt.effect('暂停头像直传签名，头像统一回落到默认头像且不写入入库值', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const upload = yield* Effect.exit(
            presignAvatarUpload({ mimeType: 'image/png', sizeBytes: 10 }),
          )
          assert.strictEqual(extractErrorCode(upload), 'UNPROCESSABLE_ENTITY')

          const me = yield* getAuthMe().pipe(
            Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
          )
          assert.isNull(me.user.avatarUrl)

          const [row] = yield* db.use((d) =>
            d.select({ image: users.image }).from(users).where(eq(users.id, MEMBER_USER_ID)),
          )
          assert.isNull(row?.image)
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
        Effect.provide(harness.dbLayer),
      ),
  )

  it('头像写入仅影响本人，审计只存摘要，更新其他资料不清除头像', async () => {
    const logs: AuditLogInput[] = []
    const encoded = 'UklGRiQAAABXRUJQVlA4TBgAAAAv/8A/AAfQ//73v/8BAEX6/58i+p/6338='
    const avatarWebp = new File([Buffer.from(encoded, 'base64')], 'avatar.webp', {
      type: 'image/webp',
    })
    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const saved = yield* updateProfile({ avatarWebp })
            assert.include(saved.avatarUrl ?? '', '/api/avatars/' + MEMBER_USER_ID + '/')
            const owners = yield* db.use((d) =>
              d.select({ id: users.id }).from(users).where(eq(users.image, saved.avatarUrl!)),
            )
            assert.deepStrictEqual(owners, [{ id: MEMBER_USER_ID }])
            assert.strictEqual(
              (yield* updateProfile({ name: '新名字' })).avatarUrl,
              saved.avatarUrl,
            )
            const malformed = yield* Effect.exit(
              updateProfile({
                avatarWebp: new File([avatarWebp.slice(0, -8)], 'bad.webp', { type: 'image/webp' }),
              }),
            )
            assert.strictEqual(extractErrorCode(malformed), 'UNPROCESSABLE_ENTITY')
            assert.isNull((yield* updateProfile({ avatarWebp: null })).avatarUrl)
            // 上传完成后账号被停用，资料写入回滚，待回收记录必须保留。
            yield* db.use((d) =>
              d.update(users).set({ status: 'disabled' }).where(eq(users.id, MEMBER_USER_ID)),
            )
            const rejected = yield* Effect.exit(updateProfile({ avatarWebp }))
            assert.strictEqual(extractErrorCode(rejected), 'ACCOUNT_DISABLED')
            const pending = yield* db.use((d) =>
              d
                .select()
                .from(storageDeleteQueue)
                .where(eq(storageDeleteQueue.reason, 'avatar_pending')),
            )
            assert.lengthOf(pending, 1)
            const storage = yield* StorageService
            assert.isNotNull(yield* storage.headObject(pending[0]!.objectKey))
          }),
        )
        .pipe(
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(
            Layer.mergeAll(
              harness.dbLayer,
              auditLayerStub(logs),
              storageLayerStub(),
              EnvService.layer({ ...defaults, NODE_ENV: 'test' }),
            ),
          ),
        ),
    )
    expect(logs).toHaveLength(3)
    expect(JSON.stringify(logs)).not.toContain(encoded)
    expect(logs[0]?.afterSnapshot).toMatchObject({ avatarDigest: expect.any(String) })
    expect(logs[2]?.beforeSnapshot).toEqual(
      expect.objectContaining({ avatarDigest: expect.any(String) }),
    )
    expect(logs[2]?.afterSnapshot).toMatchObject({ avatarDigest: null })
  })

  it('会话主体在数据库中不存在时显式返回 UNAUTHORIZED，禁止静默兜底假数据', async () => {
    const exit = await Effect.runPromiseExit(
      getAuthMe().pipe(
        Effect.provideService(CurrentRequestContext, makeRequestContext(MISSING_USER_ID)),
        Effect.provideService(CurrentActor, makeActor(MISSING_USER_ID)),
        Effect.provide(harness.dbLayer),
      ),
    )

    expect(extractErrorCode(exit)).toBe('UNAUTHORIZED')
  })

  it('数据库中账号已禁用时显式返回 ACCOUNT_DISABLED', async () => {
    const pgDb = drizzle({ client: harness.pg })
    await pgDb.update(users).set({ status: 'disabled' }).where(eq(users.id, MEMBER_USER_ID))

    try {
      const exit = await Effect.runPromiseExit(
        getAuthMe().pipe(
          Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(harness.dbLayer),
        ),
      )

      expect(extractErrorCode(exit)).toBe('ACCOUNT_DISABLED')
    } finally {
      await pgDb.update(users).set({ status: 'active' }).where(eq(users.id, MEMBER_USER_ID))
    }
  })
})

describe('auth 密码重置与改密安全边界', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  for (const [kind, next] of [
    ['同值', 'VerlumaMember!2026'],
    ['等价', 'ＶｅｒｌｕｍａMember!2026'],
    ['常见', 'passwordpassword'],
    ['过短', 'OldPass!2026'],
  ] as const) {
    effectIt.effect('强制改密拒绝' + kind + '密码且保留原凭据和会话代次', () => {
      const logs: AuditLogInput[] = []
      return harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            yield* db.use((d) =>
              d.update(users).set({ mustChangePassword: true }).where(eq(users.id, MEMBER_USER_ID)),
            )
            const read = db.use((d) =>
              d
                .select({
                  mustChange: users.mustChangePassword,
                  epoch: users.sessionEpoch,
                  password: accounts.password,
                })
                .from(users)
                .innerJoin(accounts, eq(users.id, accounts.userId))
                .where(eq(users.id, MEMBER_USER_ID)),
            )
            const before = yield* read
            const exit = yield* Effect.exit(
              changePassword({
                currentPassword: 'VerlumaMember!2026',
                newPassword: next,
                revokeOtherSessions: true,
              }),
            )
            assert.strictEqual(extractErrorCode(exit), 'VALIDATION_ERROR')
            if (kind === '同值' || kind === '等价') {
              assert.isTrue(Exit.isFailure(exit))
              if (Exit.isFailure(exit)) {
                assert.match((Cause.squash(exit.cause) as AppError).message, /相同或等价/)
              }
            }
            assert.deepStrictEqual(yield* read, before)
            assert.isEmpty(logs)
          }),
        )
        .pipe(
          Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(
            Layer.mergeAll(
              harness.dbLayer,
              auditLayerStub(logs),
              SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
            ),
          ),
        )
    })
  }

  effectIt.effect('保留其他会话时改密也递增代次并撤销本用户的待验证登录挑战', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const expiresAt = instantToDate((yield* currentInstant).add({ minutes: 10 }))
          yield* db.use((d) =>
            d.insert(verifications).values([
              { identifier: '2fa-member', value: MEMBER_USER_ID, expiresAt },
              { identifier: '2fa-attempts-2fa-member', value: '1', expiresAt },
              { identifier: '2fa-otp-2fa-member', value: 'pending', expiresAt },
              { identifier: '2fa-other', value: MISSING_USER_ID, expiresAt },
              { identifier: 'trust-device-member', value: MEMBER_USER_ID, expiresAt },
            ]),
          )
          const store = yield* SessionStoreService
          const epoch = yield* store.getUserEpoch(MEMBER_USER_ID)
          yield* changePassword({
            currentPassword: 'VerlumaMember!2026',
            newPassword: 'NewPassword!2026',
            revokeOtherSessions: false,
          })
          assert.strictEqual(yield* store.getUserEpoch(MEMBER_USER_ID), epoch + 1)
          const rows = yield* db.use((d) =>
            d
              .select({ identifier: verifications.identifier })
              .from(verifications)
              .orderBy(verifications.identifier),
          )
          assert.deepStrictEqual(
            rows.map((row) => row.identifier),
            ['2fa-other', 'trust-device-member'],
          )
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
        Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            auditLayerStub(),
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      ),
  )

  it('改密期间密码被管理员并发重置时条件原子更新拒绝覆盖并返回 CONFLICT', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const credentialWhere = and(
      eq(accounts.userId, MEMBER_USER_ID),
      eq(accounts.providerId, 'credential'),
    )
    const [original] = await pgDb
      .select({ password: accounts.password })
      .from(accounts)
      .where(credentialWhere)
    const adminResetHash = 'admin-reset-hash-concurrency'
    const knownPassword = 'MidFlightOldPass!2026'
    const knownPasswordHash = await Effect.runPromise(hashPasswordEffect(knownPassword))
    await pgDb.update(accounts).set({ password: knownPasswordHash }).where(credentialWhere)

    // 模拟管理员 resetUserPassword 在事务外校验之后、改密事务执行之前改写密码
    const layer = Layer.mergeAll(
      Layer.effect(
        DbService,
        Effect.gen(function* () {
          const base = yield* DbService
          return DbService.of({
            ...base,
            withTransaction: (effect, options) =>
              Effect.gen(function* () {
                yield* base.use((d) =>
                  d.update(accounts).set({ password: adminResetHash }).where(credentialWhere),
                )
                return yield* base.withTransaction(effect, options)
              }),
          })
        }),
      ).pipe(Layer.provide(harness.dbLayer)),
      auditLayerStub(),
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
    )

    try {
      const exit = await Effect.runPromiseExit(
        changePassword({
          currentPassword: knownPassword,
          newPassword: 'NewPassword!2026',
          revokeOtherSessions: true,
        }).pipe(
          Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(layer),
        ),
      )

      expect(extractErrorCode(exit)).toBe('CONFLICT')

      const [after] = await pgDb
        .select({ password: accounts.password })
        .from(accounts)
        .where(credentialWhere)
      expect(after?.password).toBe(adminResetHash)
    } finally {
      await pgDb
        .update(accounts)
        .set({ password: original?.password ?? null })
        .where(credentialWhere)
    }
  })

  it('凭据密码缺失时 changePassword 必须 fail-closed 返回 INVALID_CREDENTIALS', async () => {
    const exit = await Effect.runPromiseExit(
      changePassword({
        currentPassword: 'whatever-password',
        newPassword: 'NewPassword!2026',
        revokeOtherSessions: true,
      }).pipe(
        Effect.provideService(CurrentRequestContext, makeRequestContext(MISSING_USER_ID)),
        Effect.provideService(CurrentActor, makeActor(MISSING_USER_ID)),
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            auditLayerStub(),
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      ),
    )

    expect(extractErrorCode(exit)).toBe('INVALID_CREDENTIALS')
  })

  it.each([
    ['ACCOUNT_DISABLED', { status: 'disabled' }],
    ['PASSWORD_CHANGE_REQUIRED', { mustChangePassword: true }],
    ['TWO_FACTOR_REQUIRED', { twoFactorEnabled: false }],
  ] as const)('更新个人资料前账号状态已变为 %s，拒绝写入且不记录成功审计', async (code, patch) => {
    const logs: AuditLogInput[] = []
    await Effect.runPromise(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const where = eq(users.id, MEMBER_USER_ID)
            yield* db.use((d) => d.update(users).set(patch).where(where))
            const exit = yield* Effect.exit(updateProfile({ email: 'changed@example.test' }))
            assert.strictEqual(extractErrorCode(exit), code)
            const [profile] = yield* db.use((d) =>
              d.select({ email: users.email }).from(users).where(where),
            )
            assert.strictEqual(profile?.email, 'member@verluma.dev')
            assert.isEmpty(logs)
          }),
        )
        .pipe(
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(
            EnvService.layer({
              ...defaults,
              NODE_ENV: 'test',
              AUTH_2FA_POLICY: 'optional',
              AUTH_2FA_ROLES: 'member',
            }),
          ),
          Effect.provide(Layer.mergeAll(harness.dbLayer, auditLayerStub(logs), storageLayerStub())),
        ),
    )
  })

  effectIt.effect('相同邮箱保留验证标记，修改邮箱原子清除验证标记', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const where = eq(users.id, MEMBER_USER_ID)
          yield* db.use((d) => d.update(users).set({ emailVerified: true }).where(where))
          yield* updateProfile({ name: '新名字', email: 'member@verluma.dev' })
          const readVerified = db.use((d) =>
            d.select({ verified: users.emailVerified }).from(users).where(where),
          )
          assert.isTrue((yield* readVerified)[0]?.verified)
          yield* updateProfile({ email: 'updated@example.test' })
          assert.isFalse((yield* readVerified)[0]?.verified)
        }),
      )
      .pipe(
        Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            auditLayerStub(),
            storageLayerStub(),
            EnvService.layer({
              ...defaults,
              NODE_ENV: 'test',
            }),
          ),
        ),
      ),
  )

  it('个人在线设备列表与单条/批量下线保持当前会话存活并清理其他会话', async () => {
    const logs: AuditLogInput[] = []
    const redisLayer = redisLayerStub()
    const layer = Layer.mergeAll(
      harness.dbLayer,
      redisLayer,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      AuthzService.layer.pipe(Layer.provide(redisLayer)),
      auditLayerStub(logs),
      SseHubService.layer({ subscribeBroadcast: false }),
    )
    const currentId = randomUUID()
    const otherIdA = randomUUID()
    const otherIdB = randomUUID()
    const foreignUserId = '0195b4e2-0000-7000-8000-000000000201'
    const foreignSessionId = randomUUID()
    const actor = makeActor(MEMBER_USER_ID)
    const reqCtx: RequestContext = { ...makeRequestContext(MEMBER_USER_ID), sessionId: currentId }

    await Effect.runPromise(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        const expiresAt = Temporal.Instant.fromEpochMilliseconds(
          (yield* Clock.currentTimeMillis) + 3_600_000,
        )
        yield* sessionStore.seedSession({
          id: currentId,
          userId: MEMBER_USER_ID,
          token: `tok-${currentId}`,
          ipAddress: '10.0.0.1',
          userAgent: 'Chrome',
          expiresAt,
        })
        yield* sessionStore.seedSession({
          id: otherIdA,
          userId: MEMBER_USER_ID,
          token: `tok-${otherIdA}`,
          ipAddress: '10.0.0.2',
          userAgent: 'Safari',
          expiresAt,
        })
        yield* sessionStore.seedSession({
          id: otherIdB,
          userId: MEMBER_USER_ID,
          token: `tok-${otherIdB}`,
          ipAddress: '10.0.0.3',
          userAgent: 'Firefox',
          expiresAt,
        })
        yield* sessionStore.seedSession({
          id: foreignSessionId,
          userId: foreignUserId,
          token: `tok-${foreignSessionId}`,
          expiresAt,
        })

        const listed = yield* listOwnSessions()
        expect(listed.items.map((item) => item.id).sort()).toEqual(
          [currentId, otherIdA, otherIdB].sort(),
        )
        expect(listed.items.find((item) => item.id === currentId)?.isCurrent).toBe(true)
        expect(listed.items.find((item) => item.id === otherIdA)?.isCurrent).toBe(false)

        const selfRevoke = yield* Effect.exit(revokeOwnSession(currentId))
        expect(extractErrorCode(selfRevoke)).toBe('FORBIDDEN')

        const foreignRevoke = yield* Effect.exit(revokeOwnSession(foreignSessionId))
        expect(extractErrorCode(foreignRevoke)).toBe('NOT_FOUND')

        expect(yield* revokeOwnSession(otherIdA)).toEqual({ id: otherIdA, revoked: true })
        expect(yield* sessionStore.findSessionById(otherIdA)).toBeNull()

        expect(yield* revokeOwnOtherSessions()).toEqual({ revokedCount: 1 })
        expect(yield* sessionStore.findSessionById(otherIdB)).toBeNull()
        expect((yield* sessionStore.findSessionById(currentId))?.session.id).toBe(currentId)
        expect(logs.map((entry) => entry.action)).toContain('auth:revoke-session')
        expect(logs.map((entry) => entry.action)).toContain('auth:revoke-other-sessions')
      }).pipe(
        Effect.provideService(CurrentRequestContext, reqCtx),
        Effect.provideService(CurrentActor, actor),
        Effect.provide(layer),
      ),
    )
  })

  effectIt.effect('强退或改密吊销失败时原密码与会话一起回滚，保留其他设备时仍更新代次', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const store = yield* SessionStoreService
          const db = yield* DbService
          const currentId = makeRequestContext(MEMBER_USER_ID).sessionId!
          const otherId = randomUUID()
          for (const id of [currentId, otherId]) {
            yield* store.seedSession({
              id,
              userId: MEMBER_USER_ID,
              token: randomUUID(),
              expiresAt: (yield* currentInstant).add({ hours: 1 }),
            })
          }
          yield* changePassword({
            currentPassword: 'VerlumaMember!2026',
            newPassword: 'UpdatedPass#2026',
            revokeOtherSessions: false,
          })
          assert.isTrue(yield* store.hasActiveSession(otherId, MEMBER_USER_ID))
          const readCredential = db.use((d) =>
            d
              .select({ password: accounts.password })
              .from(accounts)
              .where(
                and(eq(accounts.userId, MEMBER_USER_ID), eq(accounts.providerId, 'credential')),
              ),
          )
          const [before] = yield* readCredential
          const epoch = yield* store.getUserEpoch(MEMBER_USER_ID)
          const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '模拟撤销后失败' })
          const failLayer = Layer.succeed(SessionStoreService, {
            ...store,
            revokeSessionById: (...args) =>
              store.revokeSessionById(...args).pipe(Effect.andThen(Effect.fail(failure))),
            revokeUserSessions: (...args) =>
              store.revokeUserSessions(...args).pipe(Effect.andThen(Effect.fail(failure))),
          })
          const change = changePassword({
            currentPassword: 'UpdatedPass#2026',
            newPassword: 'ThirdPass#20260',
            revokeOtherSessions: true,
          })
          const logs: AuditLogInput[] = []
          const faultLayer = Layer.merge(failLayer, auditLayerStub(logs))
          assert.strictEqual(
            yield* Effect.flip(revokeOwnSession(otherId).pipe(Effect.provide(faultLayer))),
            failure,
          )
          assert.strictEqual(
            yield* Effect.flip(revokeOwnOtherSessions().pipe(Effect.provide(faultLayer))),
            failure,
          )
          assert.strictEqual(yield* Effect.flip(change.pipe(Effect.provide(faultLayer))), failure)
          assert.isEmpty(logs)
          assert.isTrue((yield* readCredential)[0]?.password === before?.password)
          assert.strictEqual(yield* store.getUserEpoch(MEMBER_USER_ID), epoch)
          assert.isTrue(yield* store.hasActiveSession(otherId, MEMBER_USER_ID))
          yield* change
          assert.isTrue(yield* store.hasActiveSession(currentId, MEMBER_USER_ID))
          assert.isFalse(yield* store.hasActiveSession(otherId, MEMBER_USER_ID))
          assert.strictEqual(yield* store.getUserEpoch(MEMBER_USER_ID), epoch + 1)
        }),
      )
      .pipe(
        Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
        Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            auditLayerStub(),
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      ),
  )
})
