import { assert, it as effectIt } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { type AppError } from '#shared/errors'
import { hashPasswordEffect } from '#shared/password'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { ALL_PERMISSIONS, createAuthzEvaluator, loadDefaultAuthzBundle } from '@verluma/authz'
import { instantToDate } from '@verluma/db/columns'
import { accounts, users, verifications } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import {
  changePassword,
  getAuthMe,
  presignAvatarUpload,
  updateAvatar,
  updateProfile,
} from './service.ts'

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
    dataScope: 'SELF_ONLY',
    visibleDepartmentIds: [],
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
      dataScope: 'ALL',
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

  it.each([
    ['未经转码的直传头像', 'avatars/2026/01/0195b4e2-0000-7000-8000-000000000999', null],
    ['历史外部头像', 'https://cdn.verluma.dev/avatar.png', 'https://cdn.verluma.dev/avatar.png'],
  ])('%s 按安全策略返回头像地址', async (_label, image, expected) => {
    const pgDb = drizzle({ client: harness.pg })
    await pgDb.update(users).set({ image }).where(eq(users.id, MEMBER_USER_ID))

    try {
      const result = await Effect.runPromise(
        getAuthMe().pipe(
          Effect.provideService(CurrentRequestContext, makeRequestContext(MEMBER_USER_ID)),
          Effect.provideService(CurrentActor, makeActor(MEMBER_USER_ID)),
          Effect.provide(harness.dbLayer),
        ),
      )

      expect(result.user.avatarUrl).toBe(expected)
    } finally {
      await pgDb.update(users).set({ image: null }).where(eq(users.id, MEMBER_USER_ID))
    }
  })

  effectIt.effect('暂停头像直传签名和绑定，允许清空自己的历史头像引用', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const objectKey = 'avatars/2026/01/shared'
          yield* db.use((d) =>
            d.update(users).set({ image: objectKey }).where(eq(users.id, MEMBER_USER_ID)),
          )

          const upload = yield* Effect.exit(
            presignAvatarUpload({ mimeType: 'image/png', sizeBytes: 10 }),
          )
          const bind = yield* Effect.exit(updateAvatar({ objectKey }))
          assert.strictEqual(extractErrorCode(upload), 'UNPROCESSABLE_ENTITY')
          assert.strictEqual(extractErrorCode(bind), 'UNPROCESSABLE_ENTITY')
          assert.deepEqual(yield* updateAvatar({ objectKey: null }), { avatarUrl: null })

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

  effectIt.effect('保留其他会话时改密也撤销本用户的待验证登录挑战', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const expiresAt = instantToDate((yield* currentInstant).add({ minutes: 10 }))
          yield* db.use((d) =>
            d.insert(verifications).values([
              { identifier: '2fa-member', value: MEMBER_USER_ID, expiresAt },
              { identifier: '2fa-attempts-2fa-member', value: '1', expiresAt },
              { identifier: '2fa-other', value: MISSING_USER_ID, expiresAt },
              { identifier: 'trust-device-member', value: MEMBER_USER_ID, expiresAt },
            ]),
          )
          yield* changePassword({
            currentPassword: 'VerlumaMember!2026',
            newPassword: 'NewPassword!2026',
            revokeOtherSessions: false,
          })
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
        Effect.provide(Layer.mergeAll(harness.dbLayer, AuditService.layerStub())),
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
      AuditService.layerStub(),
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
        Effect.provide(Layer.mergeAll(harness.dbLayer, AuditService.layerStub())),
      ),
    )

    expect(extractErrorCode(exit)).toBe('INVALID_CREDENTIALS')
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
        Effect.provide(Layer.mergeAll(harness.dbLayer, AuditService.layerStub())),
      ),
  )
})
