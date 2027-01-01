import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { beforeAll } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import {
  assembleAssessment,
  evidenceRules,
  type EvidenceOption,
} from '#shared/context-engine/assembly'
import { StepContextProvider } from '#shared/context-provider'
import { currentInstant } from '#shared/current-instant'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import type { ContextEvidence } from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'

import { stepContextLayer } from './module.ts'
import { ContextBackend, type IndependentContext } from './ports.ts'
import { readEvidence } from './service.ts'

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
}, 30000)

const review = {
  query: '检查收货分类',
  readings: ['inbound_type', '收货分类', '编码'],
  budgetMs: 3000,
}
function entry(ref: string, extra: Partial<ContextEvidence> = {}): EvidenceOption {
  return {
    item: {
      ref,
      title: '进货手册',
      text: '收货分类的编码为 inbound_type。',
      revision: '第一版',
      source: 'document',
      precision: 'exact',
      reviewRequired: false,
      locations: [{ kind: 'element', label: '存货' }],
      ...extra,
    },
    matches: [0, 1],
    literal: [0, 1],
  }
}

// 独立系统控制交付顺序和需求归属。正文按其原生引用权威回读，不能直接把顺序当成可用性。
function engine(entries: EvidenceOption[]): IndependentContext {
  return {
    kind: 'engine',
    id: 'inventory',
    rules: evidenceRules,
    snapshot: async () => ({ generation: 'inventory-first' }),
    read: async (_, refs, __, { binding }) => ({
      binding,
      items: refs.map((ref) => entries.find(({ item }) => item.ref === ref)!.item),
    }),
    assess: async (reader, input, _, window) => ({
      binding: window.binding,
      packet: assembleAssessment(
        input,
        { ...window, subject: reader.userId },
        {
          runId: randomUUID(),
          aspects: [input.query, ...(input.aspects ?? [])],
          gaps: [],
          trace: [],
          candidates: entries.length,
          fallback: false,
        },
        entries,
        { order: (options) => [...options.keys()] },
      ),
    }),
  }
}

const fixture = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const userId = randomUUID()
  const roleId = randomUUID()
  const sessionId = randomUUID()
  const secondSession = randomUUID()
  yield* db.use((d) => d.insert(users).values({ id: userId, name: '核对员', username: userId }))
  yield* db.use((d) =>
    d.insert(roles).values({
      id: roleId,
      name: roleId,
      code: roleId,
      permissions: ['context:read'],
      dataScope: 'ALL',
    }),
  )
  yield* db.use((d) => d.insert(userRoles).values({ userId, roleId }))
  for (const id of [sessionId, secondSession]) {
    yield* (yield* SessionStoreService).seedSession({
      id,
      userId,
      token: randomUUID(),
      expiresAt: (yield* currentInstant).add({ hours: 1 }),
    })
  }
  const user = (yield* loadPrincipalFromDb(userId, true))!
  const provider = (yield* StepContextProvider)!
  const run = <A, E, R>(
    entries: EvidenceOption[],
    program: Effect.Effect<A, E, R>,
    session = sessionId,
  ) =>
    program.pipe(
      Effect.provideService(ContextBackend, engine(entries)),
      Effect.provideService(CurrentActor, user),
      Effect.provideService(CurrentRequestContext, {
        traceId: randomUUID(),
        user,
        sessionId: session,
        authMode: 'cookie',
        ipAddress: null,
        userAgent: null,
      }),
    )
  const check = (entries: EvidenceOption[], previousGeneration?: string) =>
    run(entries, provider.check({ ...review, previousGeneration }))
  const revoke = db.use((d) => d.update(roles).set({ permissions: [] }).where(eq(roles.id, roleId)))
  return { check, run, provider, revoke, secondSession }
})
function services() {
  const db = harness.dbLayer
  return stepContextLayer().pipe(
    Layer.provideMerge(
      Layer.mergeAll(db, AuthzService.layer, SessionStoreService.layer.pipe(Layer.provide(db))),
    ),
  )
}

it.live('只发出命中对象且参与需求裁决的精确文档，忽略背景、业务记录与普通日志', () =>
  Effect.gen(function* () {
    const { check, run, provider } = yield* fixture()
    const target = entry('current', { text: '收货分类的编码为 inbound_type。由仓储人员维护。' })
    const distractions = [
      { ...entry('background'), background: true },
      entry('record', { source: 'record' }),
      { ...entry('other'), matches: [], literal: [] },
      entry('log', { text: '网关按天汇总 inbound_type 的使用次数。' }),
      entry('unrelated', { text: '旧档案的编码为 inbound_type。' }),
      ...Array.from({ length: 4 }, (_, n) => entry('index-' + n, { text: '索引已归档。' })),
    ]
    const all = [...distractions, target]
    const result = yield* check(all)
    assert.equal(result.state, 'evidence')
    assert.isDefined(result.ref)
    assert.isDefined(result.generation)
    assert.isUndefined(result.proof)
    assert.deepEqual(yield* run(all, provider.check({ ...review, budgetMs: 0 })), {
      state: 'unavailable',
    })
    assert.deepEqual(result.refs, [result.ref])
    assert.equal((yield* run(all, readEvidence({ ref: result.ref }))).text, target.item.text)
    assert.equal((yield* check([target, ...distractions], result.generation)).state, 'evidence')
    const partial = yield* check(distractions)
    assert.equal(partial.state, 'partial')
    assert.isUndefined(partial.ref)
    assert.isUndefined(partial.refs)
    const basic = yield* run(all, provider.check({ query: '收货分类', budgetMs: 3000 }))
    assert.deepEqual(basic.refs, [result.ref])
    const split = yield* check([
      { ...target, matches: [0], literal: [0] },
      { ...entry('alternate'), matches: [1], literal: [1] },
    ])
    assert.equal(split.state, 'partial')
  }).pipe(Effect.provide(services())),
)

it.live('保留同主体反例并阻断确认，换版、过期、权限收窄与引用超限均不交付', () =>
  Effect.gen(function* () {
    const { check, revoke, run, provider, secondSession } = yield* fixture()
    const original = entry('guide')
    const first = yield* check([original])
    assert.equal(first.state, 'evidence')
    assert.isDefined(first.generation)
    const changedSession = yield* run(
      [original],
      provider.check({ ...review, previousGeneration: first.generation }),
      secondSession,
    )
    assert.equal(changedSession.state, 'stale')
    const otherReader = yield* fixture()
    const differentScope = yield* otherReader.check([original], first.generation)
    assert.equal(differentScope.state, 'stale')
    assert.isUndefined(differentScope.ref)
    const denial = entry('note', { text: '收货分类的编码不是 inbound_type。' })
    assert.equal((yield* check([denial])).state, 'refuted')
    for (const entries of [
      [denial, original],
      [original, denial],
      [entry('combined', { text: original.item.text + denial.item.text })],
      [original, entry('other', { text: '收货分类的编码为 receive_kind。' })],
    ]) {
      const blocked = yield* check(entries, first.generation)
      assert.equal(blocked.state, 'conflict')
      assert.isUndefined(blocked.ref)
      assert.isUndefined(blocked.refs)
    }
    const changed = yield* check([entry('guide', { revision: '第二版' })], first.generation)
    assert.equal(changed.state, 'stale')
    assert.isUndefined(changed.ref)
    const large = yield* check(Array.from({ length: 9 }, (_, n) => entry('doc-' + n)))
    assert.equal(large.state, 'partial')
    assert.isUndefined(large.refs)
    const expired = yield* Effect.flip(check([entry('old', { validTo: '2000-01-01T00:00:00Z' })]))
    assert.equal(expired.code, 'UNPROCESSABLE_ENTITY')
    yield* revoke
    assert.equal((yield* Effect.flip(check([original], first.generation))).code, 'FORBIDDEN')
  }).pipe(Effect.provide(services())),
)
