import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, it } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, beforeAll, beforeEach, describe, vi } from 'vitest'

import { noticeProposal } from '#features/notices/proposal'
import { noticeVersion } from '#features/notices/queries'
import { createNotice, getNoticeById, updateNotice } from '#features/notices/service'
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
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { whileWriterHoldsLock } from '#testing/postgres-lock'
import { hatchetLayerStub } from '#testing/stubs/index'
import { CreateNoticeInputSchema, ProposedChangeSchema, type ProposalCard } from '@verluma/contract'
import { ALL_PERMISSIONS } from '@verluma/contract/permissions'
import { auditLogs, notices, proposals, roles, userRoles, users } from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { requiredActions } from './logic.ts'
import { DelegationCheck } from './ports.ts'
import { listProposals, proposalCapabilities, propose, reviewProposal } from './service.ts'

const services = <E>(db: Layer.Layer<DbService, E>) =>
  Layer.mergeAll(
    db,
    AuthzService.layer,
    AuditService.layerLive.pipe(Layer.provide(db)),
    SessionStoreService.layer.pipe(Layer.provide(db)),
    Layer.succeed(ModuleRegistry, moduleRegistry),
    SseHubService.layer(),
    hatchetLayerStub(),
    Layer.succeed(DelegationCheck, (value, actor, client, kind) =>
      Effect.gen(function* () {
        assert.isDefined(yield* CurrentTx)
        assert.equal(kind, 'notice')
        assert.deepInclude(value, { actor, client })
        return value
      }),
    ),
  )

const external = moduleAvailable('external')
const fixture = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const owner = randomUUID(),
    other = randomUUID(),
    roleId = randomUUID()
  const ids = [owner, other]
  yield* db.use((d) =>
    d.insert(users).values(ids.map((id) => ({ id, name: '测试账号', username: id }))),
  )
  const allowed = ['notice:read', 'notice:write']
  if (!external) {
    allowed.push('ai:use', 'ai:mutate')
  }
  yield* db.use((d) =>
    d.insert(roles).values({
      id: roleId,
      code: roleId,
      name: '公告编辑',
      permissions: ALL_PERMISSIONS.filter((p) => allowed.includes(p)),
    }),
  )
  yield* db.use((d) => d.insert(userRoles).values(ids.map((userId) => ({ userId, roleId }))))
  const store = yield* SessionStoreService
  const expiresAt = (yield* currentInstant).add({ hours: 1 })
  for (const id of ids) {
    yield* store.seedSession({ id, userId: id, token: randomUUID(), expiresAt })
  }
  const as = <A, E, R>(
    id: string,
    work: Effect.Effect<A, E, R>,
    authMode: 'cookie' | 'bearer' = 'cookie',
  ) =>
    Effect.gen(function* () {
      const user = (yield* loadPrincipalFromDb(id, true))!
      return yield* work.pipe(
        Effect.provideService(CurrentActor, user),
        Effect.provideService(CurrentRequestContext, {
          user,
          sessionId: id,
          authMode,
          traceId: randomUUID(),
          ipAddress: null,
          userAgent: null,
        }),
      )
    })
  const run = <A, E, R>(work: Effect.Effect<A, E, R>) => as(owner, work)
  const draft = yield* run(
    createNotice(
      CreateNoticeInputSchema.parse({
        title: '原稿',
        content: '仅在管理台显示的原文',
        isPinned: true,
      }),
    ),
  )
  const change = { kind: 'notice', id: draft.id, title: '新标题' } as const
  const origin = {
    source: external ? ('external' as const) : ('embedded' as const),
    client: 'test-cli',
    key: randomUUID(),
    callId: randomUUID(),
    delegation: { actor: owner, sessionId: owner, client: 'test-cli' },
  }
  const create = run(propose(change, origin))
  const card = Effect.gen(function* () {
    return yield* run(reviewProposal((yield* create).id))
  })
  const read = getNoticeById(draft.id)
  const audits = db.use((d) =>
    d
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.resourceId, draft.id), eq(auditLogs.action, 'notice:update'))),
  )
  const rows = db.use((d) => d.select().from(proposals).where(eq(proposals.actorId, owner)))
  return {
    db,
    owner,
    other,
    roleId,
    as,
    run,
    draft,
    change,
    origin,
    create,
    card,
    read,
    audits,
    rows,
  }
})

// 提案和闲置会话的默认期限同为 15 分钟，模拟到期前本人仍在操作，单独验证提案过期。
const keepReviewing = Effect.fnUntraced(function* (owner: string) {
  yield* TestClock.adjust('14 minutes')
  assert.isNotNull(yield* (yield* SessionStoreService).recordActivity(owner, owner, false))
})

function decide(
  { id, digest, version }: ProposalCard,
  action: 'confirm' | 'reject' | 'cancel' = 'confirm',
) {
  return reviewProposal(id, { id, digest, version, decision: { action } })
}

it('公告提案发起和复核保留读写权限顺序，追加助手权限不污染后续请求', () => {
  assert.deepEqual(noticeProposal.permissions, ['notice:read', 'notice:write'])
  const actions = requiredActions('notice', false)
  assert.deepEqual(actions, [...noticeProposal.permissions])
  actions.push('ai:use')
  assert.deepEqual(requiredActions('notice', true), ['notice:read', 'notice:write'])
})

const url = process.env['VERLUMA_PROPOSAL_TEST_DATABASE_URL']
describe('修改已有公告草稿', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return harness.close
  })
  beforeEach(() => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
  })
  afterEach(() => vi.unstubAllEnvs())

  it.effect('确认前不落库，审计失败回滚，重试只保留一笔业务审计和原调用回执', () =>
    Effect.gen(function* () {
      const { run, draft, change, origin, card, read, audits, rows } = yield* fixture()
      for (const extra of [
        { publishNow: true },
        { targetScope: 'all' },
        { isPinned: false },
        { title: undefined },
      ]) {
        assert.isFalse(ProposedChangeSchema.safeParse({ ...change, ...extra }).success)
      }
      const pending = yield* card
      assert.isTrue((yield* run(proposalCapabilities())).inbox)
      assert.deepEqual(pending.diff, {
        kind: 'notice',
        id: draft.id,
        targetVersion: noticeVersion(draft),
        approvalRequired: false,
        before: { title: draft.title, content: draft.content },
        after: { title: change.title, content: draft.content },
      })
      assert.equal((yield* read).title, draft.title)
      const confirm = run(decide(pending))
      const failure = yield* Effect.flip(
        confirm.pipe(
          Effect.provideService(AuditService, {
            record: () => appError('INTERNAL_SERVER_ERROR', undefined, { why: '模拟审计失败' }),
          }),
        ),
      )
      assert.equal(failure.code, 'INTERNAL_SERVER_ERROR')
      assert.equal((yield* read).title, draft.title)
      assert.equal((yield* rows)[0]?.state, 'pending')
      assert.isEmpty(yield* audits)
      using query = vi.spyOn(harness.pg, 'query')
      const confirmed = yield* confirm
      assert.lengthOf(
        query.mock.calls.filter(([sql]) => sql.includes('from "proposals"')),
        1,
      )
      const saved = yield* read
      assert.equal(confirmed.state, 'confirmed')
      assert.deepEqual(confirmed.result, {
        kind: 'notice',
        id: draft.id,
        updatedAt: saved.updatedAt,
      })
      assert.deepInclude(saved, {
        title: change.title,
        content: draft.content,
        isPinned: true,
        status: 'draft',
      })
      assert.deepEqual(yield* confirm, confirmed)
      assert.deepEqual(yield* run(reviewProposal(pending.id)), confirmed)
      assert.deepEqual(yield* run(propose(change, { ...origin, callId: randomUUID() })), {
        id: pending.id,
        state: 'confirmed',
      })
      const logs = yield* audits
      assert.lengthOf(logs, 1)
      const receipts = yield* rows
      assert.lengthOf(receipts, 1)
      assert.deepInclude(receipts[0], { callId: origin.callId, auditIds: [logs[0]!.id] })
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect.skipIf(!external)('按原委托隔离重试和确认，客户端、人员、会话、撤权分别复核', () =>
    Effect.gen(function* () {
      const { db, owner, other, roleId, as, run, change, origin, card, create, audits } =
        yield* fixture()
      const denied = Effect.provideService(DelegationCheck, () => appError('UNAUTHORIZED'))
      assert.equal((yield* Effect.flip(create.pipe(denied))).code, 'NOT_FOUND')
      const pending = yield* card
      assert.equal(
        (yield* Effect.flip(run(propose({ ...change, content: '同键改稿' }, origin)))).code,
        'CONFLICT',
      )
      assert.equal(
        (yield* Effect.flip(
          run(
            propose(change, {
              ...origin,
              delegation: { ...origin.delegation, sessionId: randomUUID() },
            }),
          ),
        )).code,
        'CONFLICT',
      )
      const client = 'other-cli'
      const second = yield* run(
        propose(change, { ...origin, client, delegation: { ...origin.delegation, client } }),
      )
      const third = yield* as(
        other,
        propose(change, {
          ...origin,
          delegation: { ...origin.delegation, actor: other, sessionId: other },
        }),
      )
      assert.equal(new Set([pending.id, second.id, third.id]).size, 3)
      assert.equal((yield* Effect.flip(as(other, reviewProposal(pending.id)))).code, 'NOT_FOUND')
      assert.equal((yield* Effect.flip(as(owner, decide(pending), 'bearer'))).code, 'UNAUTHORIZED')
      assert.equal((yield* Effect.flip(run(decide(pending)).pipe(denied))).code, 'NOT_FOUND')
      yield* db.use((d) =>
        d
          .update(roles)
          .set({ permissions: ['notice:read'] })
          .where(eq(roles.id, roleId)),
      )
      assert.equal((yield* Effect.flip(run(decide(pending)))).code, 'FORBIDDEN')
      assert.isEmpty(yield* audits)
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('预填保存和提案确认都拒绝覆盖对象变化，已发布或撤回的公告不能改稿', () =>
    Effect.gen(function* () {
      const { run, card, draft, read } = yield* fixture()
      const pending = yield* card
      const expectedVersion = noticeVersion(draft)
      yield* run(updateNotice({ id: draft.id, isPinned: false, expectedVersion }))
      const stale = run(updateNotice({ id: draft.id, title: '旧预填', expectedVersion }))
      assert.equal((yield* Effect.flip(stale)).code, 'OPTIMISTIC_LOCK_CONFLICT')
      const invalid = yield* run(decide(pending))
      assert.deepInclude(invalid, { state: 'invalid', version: pending.version + 1, result: null })
      assert.deepEqual(yield* run(decide(pending, 'cancel')), invalid)
      assert.equal((yield* read).title, draft.title)
      for (const status of ['published', 'revoked'] as const) {
        const f = yield* fixture()
        const proposal = yield* f.card
        const now = yield* currentInstant
        yield* f.db.use((d) =>
          d
            .update(notices)
            .set({ status, publishedAt: now, revokedAt: status === 'revoked' ? now : null })
            .where(eq(notices.id, f.draft.id)),
        )
        assert.equal((yield* f.run(decide(proposal))).state, 'invalid')
        assert.equal((yield* f.read).status, status)
        assert.isEmpty(yield* f.audits)
      }
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('仅改正文保留原标题，核对后发布审批规则变更须重新提案', () =>
    Effect.gen(function* () {
      const { run, draft, origin, audits } = yield* fixture()
      const proposeContent = (content: string) =>
        run(propose({ kind: 'notice', id: draft.id, content }, origin))
      assert.equal((yield* Effect.flip(proposeContent(draft.content))).code, 'CONFLICT')
      const receipt = yield* proposeContent('修订正文').pipe(
        Effect.provideService(ModuleRegistry, {
          ...moduleRegistry,
          approvalRequirement: (businessType) => Effect.succeed(businessType === 'notice.publish'),
        }),
      )
      const pending = yield* run(reviewProposal(receipt.id))
      assert.deepInclude(pending.diff, {
        after: { title: draft.title, content: '修订正文' },
        approvalRequired: true,
      })
      assert.equal((yield* run(decide(pending))).state, 'invalid')
      assert.isEmpty(yield* audits)
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('旧版提案只留查账线索，过期同键返回原编号，停收时仍可拒绝', () =>
    Effect.gen(function* () {
      const { db, run, card, create, audits } = yield* fixture()
      const old = yield* card
      yield* db.use((d) => d.update(proposals).set({ revision: 0 }).where(eq(proposals.id, old.id)))
      assert.equal((yield* Effect.flip(run(decide(old)))).code, 'CONFLICT')
      assert.equal((yield* Effect.flip(create)).code, 'CONFLICT')
      assert.deepInclude((yield* run(listProposals()))[0], { id: old.id, closed: true })
      assert.isEmpty(yield* audits)
      const expiring = yield* fixture()
      const pending = yield* expiring.card
      yield* keepReviewing(expiring.owner)
      yield* TestClock.adjust('1 minute')
      assert.deepEqual(yield* expiring.create, { id: pending.id, state: 'expired' })
      assert.equal((yield* Effect.flip(expiring.run(decide(pending)))).code, 'CONFLICT')
      assert.isEmpty(yield* expiring.audits)
      const draining = yield* fixture()
      const proposal = yield* draining.card
      vi.stubEnv('AGENT_WRITES', 'drain')
      assert.equal(
        (yield* Effect.flip(draining.run(decide(proposal)))).code,
        'UNPROCESSABLE_ENTITY',
      )
      assert.equal((yield* draining.run(decide(proposal, 'reject'))).state, 'rejected')
      assert.isEmpty(yield* draining.audits)
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  it.effect('版本冲突不领单，业务审计落库后刚好到期则连同改稿回滚', () =>
    Effect.gen(function* () {
      const { owner, run, card, read, rows, audits } = yield* fixture()
      const pending = yield* card
      const before = yield* read
      const mismatch = decide({ ...pending, version: pending.version + 1 })
      assert.equal((yield* Effect.flip(run(mismatch))).code, 'CONFLICT')
      assert.deepEqual(yield* run(reviewProposal(pending.id)), pending)

      const audit = yield* AuditService
      yield* keepReviewing(owner)
      const late = run(decide(pending)).pipe(
        Effect.provideService(AuditService, {
          record: (resource, entry) =>
            audit.record(resource, entry).pipe(Effect.tap(() => TestClock.adjust('1 minute'))),
        }),
      )
      assert.equal((yield* Effect.flip(late)).code, 'CONFLICT')
      assert.deepEqual(yield* run(reviewProposal(pending.id)), { ...pending, state: 'expired' })
      assert.deepInclude((yield* rows)[0], {
        state: 'pending',
        version: pending.version,
        result: null,
      })
      assert.deepEqual(yield* read, before)
      assert.isEmpty(yield* audits)
    }).pipe(Effect.provide(services(harness.dbLayer))),
  )

  for (const first of ['confirm', 'cancel'] as const) {
    it.live.skipIf(!url)(`PostgreSQL ${first} 先持锁，反向决定与刷新都返回真实终态`, () =>
      Effect.gen(function* () {
        const { run, card, read, rows, audits, draft, change, owner } = yield* fixture()
        const pending = yield* card
        const confirmed = first === 'confirm'
        const receipt = yield* whileWriterHoldsLock(
          run(decide(pending, first)),
          run(decide(pending, confirmed ? 'cancel' : 'confirm')),
        )
        const saved = yield* read
        assert.equal(saved.title, confirmed ? change.title : draft.title)
        assert.deepInclude(receipt, {
          state: confirmed ? 'confirmed' : 'cancelled',
          version: pending.version + 1,
          decidedBy: owner,
          result: confirmed ? { kind: 'notice', id: draft.id, updatedAt: saved.updatedAt } : null,
        })
        assert.deepEqual(yield* run(decide(pending, first)), receipt)
        assert.deepEqual(yield* run(reviewProposal(pending.id)), receipt)
        const logs = yield* audits
        assert.lengthOf(logs, confirmed ? 1 : 0)
        assert.deepEqual((yield* rows)[0]?.auditIds, confirmed ? [logs[0]!.id] : null)
      }).pipe(Effect.provide(services(DbService.layerPostgres(url!, { max: 2 })))),
    )
  }

  it.live.skipIf(!url)('PostgreSQL 两连接同键创建、并发确认仅保存一次', () =>
    Effect.gen(function* () {
      const { run, create, rows, audits } = yield* fixture()
      const [left, right] = yield* Effect.all([create, create], { concurrency: 2 })
      assert.deepEqual(left, right)
      assert.lengthOf(yield* rows, 1)
      const confirm = run(decide(yield* run(reviewProposal(left.id))))
      const [first, second] = yield* Effect.all([confirm, confirm], { concurrency: 2 })
      assert.deepEqual(first, second)
      assert.equal(first.state, 'confirmed')
      assert.lengthOf(yield* audits, 1)
    }).pipe(Effect.provide(services(DbService.layerPostgres(url!, { max: 2 })))),
  )
})
