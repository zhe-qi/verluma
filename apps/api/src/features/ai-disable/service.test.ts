import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, it } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, beforeAll, beforeEach, describe, vi } from 'vitest'

import { listProposals, proposalCapabilities, reviewProposal } from '#features/proposals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { whileWriterHoldsLock } from '#testing/postgres-lock'
import { hatchetLayerStub } from '#testing/stubs/index'
import { ALL_PERMISSIONS } from '@verluma/contract/permissions'
import { aiRuns, auditLogs, proposals, roles, userRoles, users } from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import {
  disableSelectionResult,
  previewDisableSelection,
  startDisableSelection,
  submitDisableSelection,
  syncDisableSelection,
} from './service.ts'

const services = <E>(db: Layer.Layer<DbService, E>) =>
  Layer.mergeAll(
    db,
    AuthzService.layer,
    AuditService.layerLive.pipe(Layer.provide(db)),
    SessionStoreService.layer.pipe(Layer.provide(db)),
    Layer.succeed(ModuleRegistry, moduleRegistry),
    SseHubService.layer(),
    hatchetLayerStub(),
  )

const fixture = Effect.fnUntraced(function* (size = 2) {
  const db = yield* DbService
  const owner = randomUUID(),
    reviewerId = randomUUID(),
    limited = randomUUID()
  const ids = Array.from({ length: size }, () => randomUUID()).sort()
  yield* db.use((d) =>
    d.insert(users).values(
      [owner, reviewerId, limited, ...ids].map((id, i) => ({
        id,
        username: id,
        name: '测试账号',
        isSuperAdmin: i < 2,
      })),
    ),
  )
  const roleId = randomUUID()
  yield* db.use((d) =>
    d.insert(roles).values({
      id: roleId,
      code: roleId,
      name: '仅本人复核',
      permissions: ALL_PERMISSIONS.filter((p) =>
        ['approval:read', 'approval:vote', 'user:read', 'user:write'].includes(p),
      ),
    }),
  )
  yield* db.use((d) => d.insert(userRoles).values({ userId: limited, roleId }))
  const store = yield* SessionStoreService
  const expiresAt = (yield* currentInstant).add({ hours: 1 })
  const otherSession = randomUUID()
  for (const id of [owner, reviewerId, limited, otherSession]) {
    yield* store.seedSession({
      id,
      userId: id === otherSession ? owner : id,
      token: randomUUID(),
      expiresAt,
    })
  }
  const as = <A, E, R>(id: string, work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const user = (yield* loadPrincipalFromDb(id === otherSession ? owner : id, true))!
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
  const run = <A, E, R>(work: Effect.Effect<A, E, R>) => as(owner, work)
  const view = { tabId: randomUUID(), viewVersion: 1, selectionVersion: 1 }
  const prepare = Effect.fnUntraced(function* (selectionVersion = 1) {
    const current = { ...view, selectionVersion }
    const task = yield* run(startDisableSelection(current))
    yield* run(syncDisableSelection({ ...current, ids }))
    const preview = yield* run(previewDisableSelection({ ...task, ids }))
    assert.deepEqual(
      preview.targets.map((x) => x.id),
      ids,
    )
    return { task, request: { ...task, ids, digest: preview.digest, reviewerId } }
  })
  const rows = () => db.use((d) => d.select().from(proposals).where(eq(proposals.actorId, owner)))
  const audits = () => db.use((d) => d.select().from(auditLogs).where(eq(auditLogs.actorId, owner)))
  return { db, owner, reviewerId, limited, otherSession, ids, as, run, view, prepare, rows, audits }
})

const url = process.env['VERLUMA_PROPOSAL_TEST_DATABASE_URL']
describe.skipIf(!moduleAvailable('approvals'))('完整选择提交', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return harness.close
  })
  beforeEach(() => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
  })
  afterEach(() => vi.unstubAllEnvs())

  it.effect('77 条整批核验，截断、重复、101 条及乱序改选全部拒绝', () =>
    Effect.gen(function* () {
      const { run, view, ids, prepare, rows } = yield* fixture(77)
      const { task, request } = yield* prepare()
      const changed = [...ids.slice(1), randomUUID()]
      for (const invalid of [
        [],
        ids.slice(0, 1),
        [ids[0]!, ids[0]!],
        Array.from({ length: 101 }, () => randomUUID()),
      ]) {
        assert.equal(
          (yield* Effect.flip(run(previewDisableSelection({ ...task, ids: invalid })))).code,
          'VALIDATION_ERROR',
        )
      }
      yield* run(syncDisableSelection({ ...view, ids: [...ids].reverse() }))
      assert.equal(
        (yield* Effect.flip(run(syncDisableSelection({ ...view, ids: changed })))).code,
        'CONFLICT',
      )
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection({ ...request, ids: ids.slice(0, 20) }))))
          .code,
        'CONFLICT',
      )
      yield* run(syncDisableSelection({ ...view, selectionVersion: 2, ids: changed }))
      yield* run(syncDisableSelection({ ...view, selectionVersion: 3, ids }))
      assert.equal(
        (yield* Effect.flip(
          run(syncDisableSelection({ ...view, selectionVersion: 2, ids: changed })),
        )).code,
        'CONFLICT',
      )
      assert.equal((yield* Effect.flip(run(startDisableSelection(view)))).code, 'CONFLICT')
      assert.equal((yield* Effect.flip(run(submitDisableSelection(request)))).code, 'CONFLICT')
      const replacement = yield* prepare(3)
      yield* run(startDisableSelection({ ...view, selectionVersion: 3 }))
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection(replacement.request)))).code,
        'CONFLICT',
      )
      assert.deepEqual(yield* rows(), [])
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('跨会话、撤权、目标停用、复核人越界、审计失败均无提案残留，重试一次直达复核', () =>
    Effect.gen(function* () {
      const {
        db,
        owner,
        reviewerId,
        limited,
        otherSession,
        ids,
        as,
        run,
        view,
        prepare,
        rows,
        audits,
      } = yield* fixture()
      const { request: initial } = yield* prepare()
      const stale = submitDisableSelection(initial)
      assert.equal((yield* Effect.flip(as(otherSession, stale))).code, 'CONFLICT')
      assert.equal((yield* Effect.flip(as(reviewerId, stale))).code, 'CONFLICT')
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection({ ...initial, reviewerId: owner })))).code,
        'NOT_FOUND',
      )
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection({ ...initial, reviewerId: limited })))).code,
        'DATA_SCOPE_DENIED',
      )
      assert.deepEqual(yield* as(limited, listProposals()), [])
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)))
      assert.equal((yield* Effect.flip(run(stale))).code, 'FORBIDDEN')
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: true }).where(eq(users.id, owner)))
      yield* db.use((d) => d.update(users).set({ status: 'disabled' }).where(eq(users.id, ids[0]!)))
      assert.equal((yield* Effect.flip(run(stale))).code, 'CONFLICT')
      yield* db.use((d) => d.update(users).set({ status: 'active' }).where(eq(users.id, ids[0]!)))
      assert.equal((yield* Effect.flip(run(stale))).code, 'CONFLICT')
      const { task, request } = yield* prepare()
      const submit = submitDisableSelection(request)
      const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '审计失败' })
      assert.strictEqual(
        yield* Effect.flip(
          run(submit).pipe(Effect.provideService(AuditService, { record: () => failure })),
        ),
        failure,
      )
      assert.deepEqual(yield* rows(), [])
      assert.deepEqual(yield* audits(), [])
      const { id } = yield* run(submit)
      yield* run(syncDisableSelection({ ...view, selectionVersion: 2, ids: [] }))
      // 重新登录没有旧会话凭证，空回执不代表未提交。
      assert.deepEqual(yield* as(otherSession, disableSelectionResult(task)), { id: null })
      assert.equal((yield* rows()).length, 1)
      assert.deepEqual(yield* run(disableSelectionResult(task)), { id })
      assert.deepEqual(yield* run(submit), { id })
      assert.equal(
        (yield* Effect.flip(
          run(submitDisableSelection({ ...request, ids: [ids[0]!, randomUUID()] })),
        )).code,
        'CONFLICT',
      )
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection({ ...request, reviewerId: limited })))).code,
        'CONFLICT',
      )
      assert.deepEqual(
        (yield* rows()).map((p) => [p.state, p.reviewerId, p.change]),
        [['review', reviewerId, { kind: 'disable', ids }]],
      )
      assert.deepEqual(
        (yield* audits()).map((p) => [p.resourceId, p.action]),
        [[id, 'proposal:submit']],
      )
      for (const mode of ['off', 'enabled', 'drain']) {
        vi.stubEnv('AGENT_WRITES', mode)
        assert.equal((yield* as(limited, proposalCapabilities())).inbox, mode !== 'off')
      }
      assert.equal(
        (yield* Effect.flip(run(startDisableSelection(view)))).code,
        'UNPROCESSABLE_ENTITY',
      )
      const card = yield* as(reviewerId, reviewProposal(id))
      assert.equal(
        (yield* as(
          reviewerId,
          reviewProposal(id, {
            id,
            version: card.version,
            digest: card.digest,
            decision: { action: 'approve' },
          }),
        )).state,
        'approved',
      )
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('空回执阻止迟到提交，过期、视图记录丢失或重建时拒绝旧任务', () =>
    Effect.gen(function* () {
      const { db, run, view, prepare, rows } = yield* fixture()
      const first = yield* prepare()
      assert.deepEqual(yield* run(disableSelectionResult(first.task)), { id: null })
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection(first.request)))).code,
        'CONFLICT',
      )
      const expired = yield* prepare()
      yield* TestClock.adjust('5 minutes')
      assert.equal(
        (yield* Effect.flip(run(submitDisableSelection(expired.request)))).code,
        'CONFLICT',
      )
      const lost = yield* prepare()
      yield* db.use((d) => d.delete(aiRuns).where(eq(aiRuns.tabId, view.tabId)))
      assert.equal((yield* Effect.flip(run(submitDisableSelection(lost.request)))).code, 'CONFLICT')
      yield* prepare()
      assert.equal((yield* Effect.flip(run(submitDisableSelection(lost.request)))).code, 'CONFLICT')
      assert.deepEqual(yield* rows(), [])
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  for (const first of ['approve', 'cancel'] as const) {
    it.live.skipIf(!url)(`PostgreSQL 双人复核 ${first} 先持锁，发起人与复核人查到同一回执`, () =>
      Effect.gen(function* () {
        const { db, owner, reviewerId, ids, prepare, run, as, rows, audits } = yield* fixture()
        const { request, task } = yield* prepare()
        const { id } = yield* run(submitDisableSelection(request))
        const { digest, version } = yield* as(reviewerId, reviewProposal(id))
        const approve = as(
          reviewerId,
          reviewProposal(id, { id, digest, version, decision: { action: 'approve' } }),
        )
        const cancel = run(
          reviewProposal(id, { id, digest, version, decision: { action: 'cancel' } }),
        )
        const approved = first === 'approve'
        const receipt = yield* whileWriterHoldsLock(
          approved ? approve : cancel,
          approved ? cancel : approve,
        )
        assert.deepInclude(receipt, {
          version: version + 1,
          state: approved ? 'approved' : 'cancelled',
          decidedBy: approved ? reviewerId : owner,
          result: approved ? { kind: 'disable', ids } : null,
        })
        assert.deepEqual(yield* approve, receipt)
        assert.deepEqual(yield* cancel, receipt)
        assert.deepEqual(yield* run(disableSelectionResult(task)), { id })
        const targets = yield* db.use((d) =>
          d
            .select({ status: users.status, epoch: users.sessionEpoch })
            .from(users)
            .where(inArray(users.id, ids)),
        )
        assert.deepEqual(
          targets,
          ids.map(() =>
            approved ? { status: 'disabled', epoch: 1 } : { status: 'active', epoch: 0 },
          ),
        )
        assert.deepEqual(
          (yield* audits()).map((row) => row.action),
          ['proposal:submit'],
        )
        const logs = yield* db.use((d) =>
          d.select().from(auditLogs).where(eq(auditLogs.actorId, reviewerId)),
        )
        assert.deepEqual(
          logs.map((row) => row.action),
          approved ? ['user:batch-status'] : [],
        )
        assert.deepEqual((yield* rows())[0]?.auditIds, approved ? [logs[0]!.id] : null)
      }).pipe(Effect.provide(services(DbService.layerPostgres(url!, { max: 2 })))),
    )
  }

  it.live.skipIf(!url)('PostgreSQL 两条连接并发提交只有一笔提案和一笔审计', () =>
    Effect.gen(function* () {
      const { run, prepare, rows, audits } = yield* fixture()
      const { request } = yield* prepare()
      const submit = run(submitDisableSelection(request))
      const [left, right] = yield* Effect.all([submit, submit], { concurrency: 2 })
      assert.deepEqual(left, right)
      assert.equal((yield* rows()).length, 1)
      assert.equal((yield* audits()).length, 1)
    }).pipe(Effect.provide(services(DbService.layerPostgres(url!, { max: 2 })))),
  )
})
