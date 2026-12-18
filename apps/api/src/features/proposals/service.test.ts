import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { inArray } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { afterEach, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { hatchetLayerStub } from '#testing/stubs/index'
import { users } from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { propose, reviewProposal } from './service.ts'

afterEach(() => vi.unstubAllEnvs())

it.effect.skipIf(!moduleAvailable('approvals') || !moduleAvailable('ai'))(
  '批量停用仅在批准提交后清缓存、吊销和断连，Redis 失败透传，查看回执不再吊销',
  () =>
    Effect.gen(function* () {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      const harness = yield* Effect.acquireRelease(
        Effect.promise(() => createPgliteTestHarness()),
        (h) => Effect.promise(() => h.close()),
      )
      yield* Effect.gen(function* () {
        const db = yield* DbService
        const store = yield* SessionStoreService
        const authz = yield* AuthzService
        const hub = yield* SseHubService
        const owner = randomUUID()
        const reviewer = randomUUID()
        const expiresAt = (yield* currentInstant).add({ hours: 1 })
        yield* db.use((d) =>
          d.insert(users).values(
            [owner, reviewer].map((id) => ({
              id,
              name: '测试管理员',
              username: id,
              isSuperAdmin: true,
            })),
          ),
        )
        for (const id of [owner, reviewer]) {
          yield* store.seedSession({ id, userId: id, token: randomUUID(), expiresAt })
        }
        const as = <A, E, R>(id: string, work: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const user = (yield* loadPrincipalFromDb(id, true))!
            return yield* work.pipe(
              Effect.provideService(CurrentActor, user),
              Effect.provideService(CurrentRequestContext, {
                user,
                sessionId: id,
                authMode: 'cookie',
                traceId: randomUUID(),
                ipAddress: null,
                userAgent: null,
              }),
            )
          })
        for (const fail of [false, true]) {
          const ids = [randomUUID(), randomUUID()].sort()
          yield* db.use((d) =>
            d.insert(users).values(ids.map((id) => ({ id, name: '测试目标', username: id }))),
          )
          for (const id of ids) {
            yield* store.seedSession({ id, userId: id, token: randomUUID(), expiresAt })
          }
          const { id } = yield* as(
            owner,
            propose(
              { kind: 'disable', ids },
              { source: 'embedded', callId: randomUUID(), key: randomUUID() },
            ),
          )
          const card = yield* as(owner, reviewProposal(id))
          const review = yield* as(
            owner,
            reviewProposal(id, {
              id,
              digest: card.digest,
              version: card.version,
              decision: { action: 'submit', reviewerId: reviewer },
            }),
          )
          const invalidated: string[] = []
          const disconnected: string[] = []
          const revoked: string[][] = []
          const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: 'redis-down' })
          const approve = as(
            reviewer,
            reviewProposal(id, {
              id,
              digest: review.digest,
              version: review.version,
              decision: { action: 'approve' },
            }),
          ).pipe(
            Effect.provideService(AuthzService, {
              ...authz,
              invalidateUserCache: (userId) =>
                Effect.gen(function* () {
                  assert.isUndefined(yield* CurrentTx)
                  return invalidated.push(userId)
                }),
            }),
            Effect.provideService(SseHubService, {
              ...hub,
              disconnectUser: (userId) =>
                Effect.gen(function* () {
                  assert.isUndefined(yield* CurrentTx)
                  disconnected.push(userId)
                }),
            }),
            Effect.provideService(SessionStoreService, {
              ...store,
              revokeUsersSessions: (targets) =>
                Effect.gen(function* () {
                  assert.isUndefined(yield* CurrentTx)
                  revoked.push([...targets].sort())
                  if (fail) {
                    return yield* failure
                  }
                  yield* store.revokeUsersSessions(targets)
                }),
            }),
          )
          if (fail) {
            assert.strictEqual(yield* Effect.flip(approve), failure)
          } else {
            assert.equal((yield* approve).state, 'approved')
          }
          assert.equal((yield* approve).state, 'approved')
          const rows = yield* db.use((d) =>
            d.select({ status: users.status }).from(users).where(inArray(users.id, ids)),
          )
          assert.deepEqual(
            rows.map((r) => r.status),
            ['disabled', 'disabled'],
          )
          assert.deepEqual(revoked, [ids])
          assert.deepEqual(invalidated.sort(), ids)
          assert.deepEqual(disconnected.sort(), ids)
          for (const userId of ids) {
            assert.equal(yield* store.hasActiveSession(userId, userId), fail)
          }
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
            AuthzService.layer,
            SessionStoreService.layer,
            SseHubService.layer(),
            hatchetLayerStub(),
            Layer.succeed(ModuleRegistry, moduleRegistry),
          ),
        ),
      )
    }),
)

it.effect('受控操作默认关闭，停收或配置损坏时也不能创建新提案', () =>
  Effect.gen(function* () {
    const harness = yield* Effect.acquireRelease(
      Effect.promise(() => createPgliteTestHarness()),
      (h) => Effect.promise(() => h.close()),
    )
    const layer = Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      SessionStoreService.layer,
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(CurrentActor, {
        id: randomUUID(),
        email: null,
        name: '测试',
        departmentId: null,
        isSuperAdmin: true,
        isDisabled: false,
        dataScope: 'ALL',
        visibleDepartmentIds: [],
        roles: [],
      }),
    )
    for (const value of [undefined, 'drain', 'true', 'off']) {
      vi.stubEnv('AGENT_WRITES', value)
      const result = yield* Effect.flip(
        propose(
          { kind: 'item', code: 'order', label: '测试', value: 'test' },
          { source: 'embedded', key: randomUUID(), callId: randomUUID() },
        ).pipe(Effect.provide(layer)),
      )
      assert.strictEqual('code' in result && result.code, 'UNPROCESSABLE_ENTITY')
    }
  }),
)
