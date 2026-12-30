import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { beforeAll, describe } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { saveWorkbench, selectWorkbench, workbench } from '#features/dashboard/service'
import { AiService } from '#infra/ai/ai.layer'
import { parseAiEnv } from '#infra/ai/env'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { aiConversations, aiRuns, roles, userRoles, users } from '@verluma/db/schema'

import { clarificationState } from './ai.logic.ts'
import { saveClarification, takeClarification, type ClarificationGoal } from './queries.ts'

const env = parseAiEnv({ NODE_ENV: 'test', AI_PROVIDER: 'stub' })
const model = env.aiModels[0]!
const scope = { type: 'scope', status: 'active', count: true } as const
const form = { type: 'form', draftRevision: 7 } as const
const services = <E>(db: Layer.Layer<DbService, E>) =>
  Layer.mergeAll(
    db,
    AuthzService.layer,
    SessionStoreService.layer.pipe(Layer.provide(db)),
    AiService.layer(env),
    AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
  )

const fixture = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const sessions = yield* SessionStoreService
  const userId = randomUUID()
  const roleId = randomUUID()
  const session = randomUUID()
  const other = randomUUID()
  const view = {
    conversationId: randomUUID(),
    messageCount: 2,
    modelId: model.id,
    egressPolicyId: model.egressPolicyId,
    pathname: '/system/users',
    tabId: randomUUID(),
    viewVersion: 1,
  }
  yield* db.use((d) => d.insert(users).values({ id: userId, username: userId, name: '测试账号' }))
  yield* db.use((d) =>
    d.insert(roles).values({
      id: roleId,
      name: '测试角色',
      code: roleId,
      dataScope: 'ALL',
      permissions: ['ai:use', 'user:read', 'param:read', 'param:write'],
    }),
  )
  yield* db.use((d) => d.insert(userRoles).values({ userId, roleId }))
  const expiresAt = (yield* currentInstant).add({ hours: 1 })
  for (const id of [session, other]) {
    yield* sessions.seedSession({ id, userId, token: randomUUID(), expiresAt })
  }
  yield* db.use((d) =>
    d.insert(aiConversations).values({
      id: view.conversationId,
      userId,
      title: '待答测试',
      modelId: view.modelId,
      egressPolicyId: view.egressPolicyId,
      messageCount: view.messageCount,
    }),
  )
  const run = <A, E, R>(program: Effect.Effect<A, E, R>, sessionId: string | null = session) =>
    Effect.gen(function* () {
      const user = (yield* loadPrincipalFromDb(userId, true))!
      return yield* program.pipe(
        Effect.provideService(CurrentActor, user),
        Effect.provideService(CurrentRequestContext, {
          user,
          authMode: 'cookie',
          sessionId,
          traceId: randomUUID(),
          ipAddress: null,
          userAgent: null,
        }),
      )
    })
  const rows = () => db.use((d) => d.select().from(aiRuns).where(eq(aiRuns.actorId, userId)))
  return { db, sessions, userId, roleId, session, other, view, run, rows }
})

describe('短期澄清', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return harness.close
  })
  const local = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    harness.runInRollbackTx(() => program).pipe(Effect.provide(services(harness.dbLayer)))

  it.effect('只读不改动、也不续期，满五分钟时即使记录尚在也不能领取', () =>
    local(
      Effect.gen(function* () {
        const { view, session, run, rows } = yield* fixture()
        const pointer = yield* run(saveClarification(view, scope))
        const [saved] = yield* rows()
        assert.equal(saved!.id, pointer.runId)
        assert.equal(saved!.version, pointer.version)
        assert.notInclude(JSON.stringify(saved!.state), session)
        assert.isTrue(saved!.expiresAt.equals(saved!.createdAt.add({ minutes: 5 })))
        yield* TestClock.adjust('299999 millis')
        assert.deepEqual(yield* run(takeClarification(view, pointer, false)), scope)
        yield* TestClock.adjust('1 millis')
        assert.isUndefined(yield* run(takeClarification(view, pointer, true)))
        assert.deepEqual(yield* rows(), [saved])
      }),
    ),
  )

  it.effect('同一会话只保留最新问题，旧轮次、过期版本和重复领取不能推进任务', () =>
    local(
      Effect.gen(function* () {
        const { db, run, view, rows } = yield* fixture()
        const first = yield* run(saveClarification(view, scope))
        const second = {
          ...view,
          messageCount: 4,
          pathname: '/system/params',
          tabId: randomUUID(),
        }
        yield* db.use((d) =>
          d
            .update(aiConversations)
            .set({ messageCount: 4 })
            .where(eq(aiConversations.id, view.conversationId)),
        )
        assert.deepEqual(
          yield* run(takeClarification({ ...view, messageCount: 4 }, first, false)),
          scope,
        )
        const next = yield* run(saveClarification(second, form))
        assert.isAbove(next.version, first.version)
        assert.equal((yield* Effect.flip(run(saveClarification(view, scope)))).code, 'CONFLICT')
        assert.isUndefined(yield* run(takeClarification({ ...view, messageCount: 4 }, first, true)))
        assert.isUndefined(
          yield* run(takeClarification(second, { ...next, version: first.version }, true)),
        )
        assert.equal((yield* rows()).length, 1)
        const claim = run(takeClarification(second, next, true))
        assert.deepEqual(yield* claim, form)
        assert.isUndefined(yield* claim)
        assert.deepEqual(yield* rows(), [])
      }),
    ),
  )

  it.effect('替换不影响同一人的其他会话或其他类型任务，外层回滚也能恢复待答问题', () =>
    local(
      Effect.gen(function* () {
        const { db, userId, view, run, rows } = yield* fixture()
        const other = { ...view, conversationId: randomUUID() }
        yield* db.use((d) =>
          d.insert(aiConversations).values({
            id: other.conversationId,
            userId,
            title: '另一个会话',
            modelId: view.modelId,
            egressPolicyId: view.egressPolicyId,
            messageCount: view.messageCount,
          }),
        )
        const first = yield* run(saveClarification(view, scope))
        const [row] = yield* rows()
        const unrelatedId = randomUUID()
        yield* db.use((d) =>
          d.insert(aiRuns).values({
            ...row!,
            id: unrelatedId,
            state: { type: 'disabledUsers', conversationId: view.conversationId },
          }),
        )
        const second = yield* run(saveClarification(other, { type: 'scope', count: false }))
        const replace = run(saveClarification(view, { ...scope, status: 'disabled' }))
        const rollback = db.withTransaction(replace.pipe(Effect.andThen(Effect.fail('回滚'))))
        assert.equal(yield* Effect.flip(rollback), '回滚')
        assert.deepEqual(yield* run(takeClarification(view, first, false)), scope)
        const latest = yield* replace
        assert.isUndefined(yield* run(takeClarification(view, second, true)))
        assert.sameMembers(
          (yield* rows()).map(({ id }) => id),
          [unrelatedId, latest.runId, second.runId],
        )
      }),
    ),
  )

  it.effect('严格拒绝关键词、表单正文、选中名单和无效候选，读取损坏的状态也不放行', () =>
    local(
      Effect.gen(function* () {
        const { db, view, rows, run } = yield* fixture()
        const pointer = yield* run(saveClarification(view, scope))
        const before = yield* rows()
        for (const invalid of [
          { ...scope, keyword: '禁止留存' },
          { ...scope, ids: [randomUUID()] },
          { ...scope, status: 'unknown' },
          { ...form, fields: { value: '草稿' } },
          ...[['a'], ['a', 'a'], ['a', 'hidden-1'], ['a', 'board'], ['a', '非法标识']].map(
            (ids) => ({ type: 'layout', revision: 1, ids, operation: 'remove' }),
          ),
        ]) {
          assert.equal(
            (yield* Effect.flip(run(saveClarification(view, invalid as ClarificationGoal)))).code,
            'VALIDATION_ERROR',
          )
        }
        assert.equal((yield* Effect.flip(run(saveClarification(view, form)))).code, 'CONFLICT')
        assert.equal(
          (yield* Effect.flip(run(saveClarification({ ...view, pathname: '/dashboard' }, scope))))
            .code,
          'CONFLICT',
        )
        assert.deepEqual(yield* rows(), before)
        const state = {
          ...clarificationState.parse(before[0]!.state),
          goal: { ...scope, keyword: '禁止回放' },
        }
        yield* db.use((d) => d.update(aiRuns).set({ state }).where(eq(aiRuns.id, pointer.runId)))
        assert.isUndefined(yield* run(takeClarification(view, pointer, true)))
      }),
    ),
  )

  it.effect('账号、登录会话、来源视图、当前轮次及模型均须相符，存储故障不能按未命中处理', () =>
    local(
      Effect.gen(function* () {
        const { view, run, session, other, sessions, userId, rows } = yield* fixture()
        const pointer = yield* run(saveClarification(view, scope))
        const before = yield* rows()
        const claim = takeClarification(view, pointer, true)
        assert.isUndefined(yield* (yield* fixture()).run(claim))
        assert.isUndefined(yield* run(claim, null))
        assert.isUndefined(yield* run(claim, other))
        for (const changed of [
          { conversationId: randomUUID() },
          { pathname: '/dashboard' },
          { tabId: randomUUID() },
          { viewVersion: 2 },
          { modelId: 'removed' },
          { egressPolicyId: 'new' },
          { messageCount: 0 },
        ]) {
          assert.isUndefined(yield* run(takeClarification({ ...view, ...changed }, pointer, true)))
        }
        const outage = run(claim).pipe(
          Effect.provideService(SessionStoreService, {
            ...sessions,
            hasActiveSession: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
          }),
        )
        assert.equal((yield* Effect.flip(outage)).code, 'INTERNAL_SERVER_ERROR')
        yield* sessions.revokeSessionById(session, userId)
        assert.isUndefined(yield* run(claim))
        assert.deepEqual(yield* rows(), before)
      }),
    ),
  )

  it.effect('复核会话的实时归属、部门、模型、外发策略、归档与删除状态', () =>
    local(
      Effect.gen(function* () {
        const { db, view, run, userId, rows } = yield* fixture()
        const pointer = yield* run(saveClarification(view, scope))
        const before = yield* rows()
        const owner = yield* fixture()
        const now = yield* currentInstant
        for (const changed of [
          { userId: owner.userId },
          { departmentId: randomUUID() },
          { status: 'archived' as const },
          { deletedAt: now },
          { modelId: 'new' },
          { egressPolicyId: 'new' },
        ]) {
          yield* db.use((d) =>
            d
              .update(aiConversations)
              .set({
                userId,
                departmentId: null,
                status: 'active',
                deletedAt: null,
                modelId: view.modelId,
                egressPolicyId: view.egressPolicyId,
                ...changed,
              })
              .where(eq(aiConversations.id, view.conversationId)),
          )
          assert.isUndefined(yield* run(takeClarification(view, pointer, true)))
          assert.equal((yield* Effect.flip(run(saveClarification(view, scope)))).code, 'CONFLICT')
        }
        assert.deepEqual(yield* rows(), before)
      }),
    ),
  )

  it.effect('数据范围变化或表单写权限被撤销后不得继续，只有页面读权限也无法新建表单待答', () =>
    local(
      Effect.gen(function* () {
        const { db, roleId, run, view } = yield* fixture()
        const binding = { ...view, pathname: '/system/params' }
        const pointer = yield* run(saveClarification(binding, form))
        const claim = run(takeClarification(binding, pointer, true))
        yield* db.use((d) =>
          d.update(roles).set({ dataScope: 'SELF_ONLY' }).where(eq(roles.id, roleId)),
        )
        assert.isUndefined(yield* claim)
        yield* db.use((d) =>
          d
            .update(roles)
            .set({ permissions: ['ai:use', 'param:read'] })
            .where(eq(roles.id, roleId)),
        )
        assert.isUndefined(yield* claim)
        assert.equal((yield* Effect.flip(run(saveClarification(binding, form)))).code, 'FORBIDDEN')
      }),
    ),
  )

  it.effect('工作台只保留可见候选的原始顺序，布局修订变化使回答失效', () =>
    local(
      Effect.gen(function* () {
        const { run, view } = yield* fixture()
        const binding = { ...view, pathname: '/dashboard' }
        const base = yield* run(workbench())
        const { revision } = yield* run(
          saveWorkbench({
            requestId: randomUUID(),
            sourceVersionId: null,
            mode: 'select',
            revision: base.revision,
            presetRevision: base.presetRevision,
            edits: [
              {
                op: 'add',
                id: 'second',
                card: {
                  type: 'Trend',
                  props: { range: '7d', scope: 'personal', width: 'half' },
                },
              },
            ],
          }),
        )
        const goal: ClarificationGoal = {
          type: 'layout',
          revision,
          ids: ['card5', 'second'],
          operation: 'moveFirst',
        }
        const pointer = yield* run(saveClarification(binding, goal))
        for (const ids of [
          ['card5', 'missing'],
          ['second', 'card5'],
        ]) {
          assert.equal(
            (yield* Effect.flip(run(saveClarification(binding, { ...goal, ids })))).code,
            'CONFLICT',
          )
        }
        assert.deepEqual(yield* run(takeClarification(binding, pointer, false)), goal)
        yield* run(selectWorkbench({ versionId: null, revision }))
        assert.isUndefined(yield* run(takeClarification(binding, pointer, true)))
      }),
    ),
  )
})

const pg = process.env['VERLUMA_TEST_POSTGRES_URL']
it.live.skipIf(!pg)('PostgreSQL 两连接并发首次保存仅保留一个问题，并发领取只返回一次', () =>
  Effect.gen(function* () {
    const { db, view, userId, roleId, run, rows } = yield* fixture()
    yield* Effect.addFinalizer(() =>
      db
        .withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) => d.delete(aiRuns).where(eq(aiRuns.actorId, userId)))
            yield* db.use((d) =>
              d.delete(aiConversations).where(eq(aiConversations.userId, userId)),
            )
            yield* db.use((d) => d.delete(users).where(eq(users.id, userId)))
            yield* db.use((d) => d.delete(roles).where(eq(roles.id, roleId)))
          }),
        )
        .pipe(Effect.orDie),
    )
    const save = run(saveClarification(view, scope))
    const both = yield* Effect.all([save, save], { concurrency: 2 })
    const [a, b] = both
    const [old, latest] = a.version < b.version ? [a, b] : [b, a]
    assert.deepEqual(
      (yield* rows()).map(({ id }) => id),
      [latest.runId],
    )
    assert.isUndefined(yield* run(takeClarification(view, old, true)))
    const claim = run(takeClarification(view, latest, true))
    const results = yield* Effect.all([claim, claim], { concurrency: 2 })
    assert.deepEqual(results.filter(Boolean), [scope])
    assert.deepEqual(yield* rows(), [])
  }).pipe(Effect.scoped, Effect.provide(services(DbService.layerPostgres(pg!, { max: 2 })))),
)
