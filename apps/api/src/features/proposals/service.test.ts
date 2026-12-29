import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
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
import { auditLogs, users } from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { propose, reviewProposal } from './service.ts'

afterEach(() => vi.unstubAllEnvs())

it.effect.skipIf(!moduleAvailable('approvals') || !moduleAvailable('ai'))(
  '批量停用与提案、审计和会话一起回滚，提交后缓存故障不影响断连和幂等回执',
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
        const as = <A, E, R>(id: string, work: Effect.Effect<A, E, R>, sessionId = id) =>
          Effect.gen(function* () {
            const user = (yield* loadPrincipalFromDb(id, true))!
            return yield* work.pipe(
              Effect.provideService(CurrentActor, user),
              Effect.provideService(CurrentRequestContext, {
                user,
                sessionId,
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
          const submit = (version: number, reviewerId: string = reviewer) =>
            as(
              owner,
              reviewProposal(id, {
                id,
                digest: card.digest,
                version,
                decision: { action: 'submit', reviewerId },
              }),
            )
          const review = yield* submit(card.version)
          assert.deepEqual(yield* submit(card.version), review)
          assert.deepEqual(yield* submit(card.version, reviewer.toUpperCase()), review)
          assert.equal((yield* Effect.flip(submit(review.version + 1))).code, 'CONFLICT')
          assert.deepEqual(yield* as(reviewer, reviewProposal(id)), review)
          const invalidated: string[] = []
          const disconnected: string[] = []
          const revoked: string[][] = []
          const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '模拟吊销后失败' })
          const readTargets = db.use((d) =>
            d
              .select({ status: users.status, epoch: users.sessionEpoch })
              .from(users)
              .where(inArray(users.id, ids)),
          )
          const readAudits = db.use((d) =>
            d
              .select({ id: auditLogs.id })
              .from(auditLogs)
              .where(eq(auditLogs.action, 'user:batch-status')),
          )
          const beforeCount = (yield* readAudits).length
          let shouldFail = fail
          const decision = reviewProposal(id, {
            id,
            digest: review.digest,
            version: review.version,
            decision: { action: 'approve' },
          })
          const approve = as(reviewer, decision).pipe(
            Effect.provideService(AuthzService, {
              ...authz,
              invalidateUserCache: (userId) =>
                Effect.gen(function* () {
                  assert.isUndefined(yield* CurrentTx)
                  invalidated.push(userId)
                  if (fail && userId === ids[0]) {
                    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
                      why: '模拟缓存故障',
                    })
                  }
                  return 1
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
                  assert.isDefined(yield* CurrentTx)
                  revoked.push([...targets].sort())
                  yield* store.revokeUsersSessions(targets)
                  if (shouldFail) {
                    return yield* failure
                  }
                }),
            }),
          )
          if (fail) {
            // 首次鉴权通过后，员工在另一个请求中退出，审批加锁时必须再次拒绝。
            const staleId = randomUUID()
            yield* store.seedSession({
              id: staleId,
              userId: reviewer,
              token: randomUUID(),
              expiresAt,
            })
            const stale = yield* Effect.flip(
              as(reviewer, decision, staleId).pipe(
                Effect.provideService(SessionStoreService, {
                  ...store,
                  hasActiveSession: (sessionId, userId, options) =>
                    Effect.gen(function* () {
                      const active = yield* store.hasActiveSession(sessionId, userId, options)
                      if (!options?.lock) {
                        assert.isUndefined(yield* CurrentTx)
                        assert.isTrue(active)
                        yield* store.revokeSessionById(sessionId, userId)
                      } else {
                        assert.isDefined(yield* CurrentTx)
                      }
                      return active
                    }),
                }),
              ),
            )
            assert.strictEqual('code' in stale && stale.code, 'UNAUTHORIZED')
            assert.equal((yield* as(owner, reviewProposal(id))).state, 'review')
            assert.strictEqual(yield* Effect.flip(approve), failure)
            assert.equal((yield* as(owner, reviewProposal(id))).state, 'review')
            assert.deepEqual(
              yield* readTargets,
              ids.map(() => ({ status: 'active', epoch: 0 })),
            )
            assert.lengthOf(yield* readAudits, beforeCount)
            assert.deepEqual(revoked, [ids])
            assert.isEmpty(invalidated)
            assert.isEmpty(disconnected)
            for (const userId of ids) {
              assert.isTrue(yield* store.hasActiveSession(userId, userId))
            }
            shouldFail = false
            revoked.length = 0
          }
          assert.equal((yield* approve).state, 'approved')
          assert.equal((yield* approve).state, 'approved')
          assert.deepEqual(
            yield* readTargets,
            ids.map(() => ({ status: 'disabled', epoch: 1 })),
          )
          assert.lengthOf(yield* readAudits, beforeCount + 1)
          assert.deepEqual(revoked, [ids])
          assert.deepEqual(invalidated.sort(), ids)
          assert.deepEqual(disconnected.sort(), ids)
          for (const userId of ids) {
            assert.isFalse(yield* store.hasActiveSession(userId, userId))
          }
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
            AuthzService.layer,
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
            SseHubService.layer(),
            hatchetLayerStub(),
            Layer.succeed(ModuleRegistry, moduleRegistry),
          ),
        ),
      )
    }),
  // 包含 PGlite 冷启动和多轮真实事务提交、回滚，CI 并发时可能超过默认的 5 秒。
  { timeout: 20_000 },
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
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(CurrentActor, {
        id: randomUUID(),
        email: null,
        name: '测试',
        departmentId: null,
        isSuperAdmin: true,
        isDisabled: false,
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
