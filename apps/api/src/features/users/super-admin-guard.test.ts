import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { type AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { type HatchetService } from '#infra/hatchet.layer'
import type { DeliveredUserNotification } from '#infra/inbox.layer'
import { SessionStoreService } from '#infra/session-store'
import { type AppError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, hatchetLayerStub, inboxLayerStub } from '#testing/stubs/index'
import { instantToDate } from '@verluma/db/columns'
import { users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { lockTargetUsersRepo } from './repo.ts'
import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  removeUser,
  resetUserPassword,
  updateUser,
} from './service.ts'

const SEED_SUPER_ADMIN_ID = SEED_IDS.userSuperAdmin
const SEED_MEMBER_ID = SEED_IDS.userMember
const SECOND_SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000203'
const THIRD_SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000204'
const DISABLED_SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000205'
const SOFT_DELETED_SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000206'
const DELETED_AT = Temporal.Instant.from('2026-01-01T00:00:00Z')

type GuardEnv =
  | DbService
  | AuthzService
  | AuditService
  | HatchetService
  | SessionStoreService
  | CurrentActor

describe('超级管理员启用数不变量守卫（PGlite）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function makeSuperAdminActor(id: string): AuthenticatedUser {
    return {
      id,
      email: `${id}@verluma.dev`,
      name: '超级管理员',
      departmentId: null,
      isSuperAdmin: true,
      isDisabled: false,
      roles: [
        {
          id: SEED_IDS.roleSuperAdmin,
          code: 'super_admin',
          permissions: [],
          dataScope: 'ALL',
          customDepartmentIds: [],
          scopeOverrides: [],
        },
      ],
    }
  }

  function makeContext(actor: AuthenticatedUser): RequestContext {
    return {
      traceId: 'trace-test-super-admin-guard',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: 'sess-super-admin-guard',
      user: actor,
    }
  }

  function runAs<A>(actor: AuthenticatedUser, effect: Effect.Effect<A, AppError, GuardEnv>) {
    const testLayer = Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      auditLayerStub(),
      hatchetLayerStub(),
    )
    return Effect.exit(
      harness
        .runInRollbackTx(() => effect)
        .pipe(
          Effect.provideService(CurrentRequestContext, makeContext(actor)),
          Effect.provideService(CurrentActor, actor),
          Effect.provide(testLayer),
        ),
    )
  }

  function extractErrorCode<A>(exit: Exit.Exit<A, unknown>): string | null {
    if (Exit.isSuccess(exit)) {
      return null
    }
    return (Cause.squash(exit.cause) as AppError).code
  }

  it.effect('同一用户的不同大小写不能绕过单条和批量自我保护', () =>
    Effect.gen(function* () {
      const actor = { ...makeSuperAdminActor(SEED_MEMBER_ID), isSuperAdmin: false }
      const id = SEED_MEMBER_ID.toUpperCase()
      const notifications: DeliveredUserNotification[] = []
      const result = yield* runAs(
        actor,
        Effect.gen(function* () {
          const denied = [
            yield* Effect.flip(updateUser({ id, status: 'disabled' })),
            yield* Effect.flip(batchUpdateUserStatus({ ids: [id], status: 'disabled' })),
            yield* Effect.flip(removeUser(id)),
            yield* Effect.flip(batchRemoveUsers({ ids: [id] })),
            yield* Effect.flip(
              resetUserPassword({ id, newPassword: 'Test-password-123', mustChangePassword: true }),
            ),
            yield* Effect.flip(
              assignUserRoles({ id, addRoleIds: [], removeRoleIds: [SEED_IDS.roleSuperAdmin] }),
            ),
          ]
          return denied.map((error) => error.code)
        }).pipe(Effect.provide(inboxLayerStub(notifications)), Effect.orDie),
      )
      assert.lengthOf(notifications, 0)
      assert.deepStrictEqual(
        Exit.isSuccess(result) ? result.value : null,
        Array(6).fill('FORBIDDEN'),
      )
    }),
  )

  it.effect('仍有其他启用超管时允许禁用其中一名', () =>
    Effect.gen(function* () {
      const actor = makeSuperAdminActor(SEED_SUPER_ADMIN_ID)
      const exit = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(users).values({
              id: SECOND_SUPER_ADMIN_ID,
              name: '第二超管',
              email: 'second-super@verluma.dev',
              username: 'second-super',
              status: 'active',
              isSuperAdmin: true,
            }),
          )
          const result = yield* Effect.exit(
            updateUser({ id: SECOND_SUPER_ADMIN_ID, status: 'disabled' }),
          )
          const [target] = yield* db.use((d) =>
            d
              .select({ status: users.status })
              .from(users)
              .where(eq(users.id, SECOND_SUPER_ADMIN_ID)),
          )
          return { code: extractErrorCode(result), targetStatus: target?.status }
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, { code: null, targetStatus: 'disabled' })
    }),
  )

  it.effect('已停用超管持旧主体也无法禁用最后一名启用超管', () =>
    Effect.gen(function* () {
      // 以「已停用超管」作为操作者身份注入，构造全库仅剩一名启用超管的临界态
      const actor = makeSuperAdminActor(DISABLED_SUPER_ADMIN_ID)
      const exit = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(users).values({
              id: DISABLED_SUPER_ADMIN_ID,
              name: '已停用超管',
              email: 'disabled-super@verluma.dev',
              username: 'disabled-super',
              status: 'disabled',
              isSuperAdmin: true,
            }),
          )
          const error = yield* Effect.flip(
            updateUser({ id: SEED_SUPER_ADMIN_ID.toUpperCase(), status: 'disabled' }),
          ).pipe(Effect.orDie)
          assert.include(error, { code: 'ACCOUNT_DISABLED', status: 403 })
          const [target] = yield* db.use((d) =>
            d.select({ status: users.status }).from(users).where(eq(users.id, SEED_SUPER_ADMIN_ID)),
          )
          return { targetStatus: target?.status }
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, { targetStatus: 'active' })
    }),
  )

  it.effect('已停用超管持旧主体提交批量禁用时不改动任何账号', () =>
    Effect.gen(function* () {
      const actor = makeSuperAdminActor(DISABLED_SUPER_ADMIN_ID)
      const exit = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(users).values({
              id: DISABLED_SUPER_ADMIN_ID,
              name: '已停用超管',
              email: 'disabled-super@verluma.dev',
              username: 'disabled-super',
              status: 'disabled',
              isSuperAdmin: true,
            }),
          )
          const error = yield* Effect.flip(
            batchUpdateUserStatus({
              ids: [SEED_SUPER_ADMIN_ID.replace('b4e', 'B4e'), SEED_MEMBER_ID],
              status: 'disabled',
            }),
          ).pipe(Effect.orDie)
          assert.include(error, { code: 'ACCOUNT_DISABLED', status: 403 })
          const [target] = yield* db.use((d) =>
            d.select({ status: users.status }).from(users).where(eq(users.id, SEED_SUPER_ADMIN_ID)),
          )
          const [member] = yield* db.use((d) =>
            d.select({ status: users.status }).from(users).where(eq(users.id, SEED_MEMBER_ID)),
          )
          return {
            targetStatus: target?.status,
            memberStatus: member?.status,
          }
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        targetStatus: 'active',
        memberStatus: 'active',
      })
    }),
  )

  it.effect('批量禁用仍有其他启用超管时允许', () =>
    Effect.gen(function* () {
      const actor = makeSuperAdminActor(SEED_SUPER_ADMIN_ID)
      const exit = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(users).values({
              id: SECOND_SUPER_ADMIN_ID,
              name: '第二超管',
              email: 'second-super@verluma.dev',
              username: 'second-super',
              status: 'active',
              isSuperAdmin: true,
            }),
          )
          const result = yield* Effect.exit(
            batchUpdateUserStatus({
              ids: [SECOND_SUPER_ADMIN_ID.toUpperCase(), SECOND_SUPER_ADMIN_ID, SEED_MEMBER_ID],
              status: 'disabled',
            }),
          )
          const [target] = yield* db.use((d) =>
            d
              .select({ status: users.status })
              .from(users)
              .where(eq(users.id, SECOND_SUPER_ADMIN_ID)),
          )
          return { code: extractErrorCode(result), targetStatus: target?.status }
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, { code: null, targetStatus: 'disabled' })
    }),
  )

  it.effect('repo 仅锁定未删除且启用状态的超管，并按 id 固定升序返回', () =>
    Effect.gen(function* () {
      const actor = makeSuperAdminActor(SEED_SUPER_ADMIN_ID)
      const exit = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          // 故意乱序插入，验证返回顺序由 ORDER BY id 而非插入顺序决定
          yield* db.use((d) =>
            d.insert(users).values([
              {
                id: THIRD_SUPER_ADMIN_ID,
                name: '第三超管',
                email: 'third-super@verluma.dev',
                username: 'third-super',
                status: 'active',
                isSuperAdmin: true,
              },
              {
                id: SECOND_SUPER_ADMIN_ID,
                name: '第二超管',
                email: 'second-super@verluma.dev',
                username: 'second-super',
                status: 'active',
                isSuperAdmin: true,
              },
              {
                id: DISABLED_SUPER_ADMIN_ID,
                name: '已停用超管',
                email: 'disabled-super@verluma.dev',
                username: 'disabled-super',
                status: 'disabled',
                isSuperAdmin: true,
              },
              {
                id: SOFT_DELETED_SUPER_ADMIN_ID,
                name: '已删除超管',
                email: 'soft-deleted-super@verluma.dev',
                username: 'soft-deleted-super',
                status: 'active',
                isSuperAdmin: true,
                deletedAt: instantToDate(DELETED_AT),
              },
            ]),
          )
          return yield* lockTargetUsersRepo([], true)
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : []
      assert.deepStrictEqual(value, [
        SEED_SUPER_ADMIN_ID,
        SECOND_SUPER_ADMIN_ID,
        THIRD_SUPER_ADMIN_ID,
      ])
    }),
  )
})
