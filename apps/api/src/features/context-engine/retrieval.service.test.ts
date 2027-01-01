import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { expect, it, vi } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import type { RetrievalPolicy } from '#infra/context-engine/retrieval'
import { DbService } from '#infra/db.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/redis.stub'
import { ContextManifestSchema } from '@verluma/contract'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'
import { ContextDatabase } from './ports.ts'
import { executeContextBuild } from './provisioning.ts'
import type { BuildKey } from './queries.ts'
import {
  assess,
  createDocument,
  fitsRetrieval,
  readEvidence,
  upload,
  resolveWithPlan,
  submitRevision,
} from './service.ts'

const roles = {
  app: 'app_user',
  source: 'ce_source',
  reader: 'ce_reader',
  revoker: 'ce_revoker',
  intake: 'ce_intake',
  worker: 'ce_worker',
  publisher: 'ce_publisher',
}

const reader = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const id = randomUUID()
  const sessionId = randomUUID()
  const role = randomUUID()
  yield* db.executeRows(
    sql`INSERT INTO public."user"(id,username,name) VALUES (${id},${id},'检索测试账号')`,
  )
  yield* db.executeRows(
    sql`INSERT INTO roles(id,name,code,permissions) VALUES (${role},'资料编辑',${role},ARRAY['context:read','context:write'])`,
  )
  yield* db.executeRows(sql`INSERT INTO user_roles(user_id,role_id) VALUES (${id},${role})`)
  yield* db.executeRows(
    sql`INSERT INTO "session"(id,user_id,token,expires_at) VALUES (${sessionId},${id},${randomUUID()},clock_timestamp()+interval '1 hour')`,
  )
  const user = yield* loadPrincipalFromDb(id, true)
  if (!user) {
    return yield* Effect.die('未加载测试主体')
  }
  return <A, E, R>(run: Effect.Effect<A, E, R>) =>
    run.pipe(
      Effect.provideService(CurrentActor, user),
      Effect.provideService(CurrentRequestContext, {
        traceId: randomUUID(),
        user,
        sessionId,
        authMode: 'cookie',
        ipAddress: null,
        userAgent: null,
      }),
    )
})

it('精确预选先于截断，组件失败或超限时按获准范围回退并逐次复核', async ({ onTestFinished }) => {
  const harness = await createPgliteTestHarness()
  onTestFinished(() => harness.close())
  await harness.pg.exec(`CREATE ROLE ce_source; CREATE ROLE ce_reader; CREATE ROLE ce_revoker;
    CREATE ROLE ce_intake; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;`)
  await harness.pg.exec(contextRoleSql(roles, null))
  const layer = Layer.mergeAll(
    harness.dbLayer,
    AuthzService.layer,
    createHatchetStub(false).layer,
    redisLayerStub(),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService
      const as = yield* reader()
      const runtime = { db, roles, wakeup: () => Effect.void }
      const publish = Effect.fnUntraced(function* (body: string, validTo?: string) {
        const { documentId } = yield* as(createDocument({ collectionName: randomUUID() }))
        const { buildId } = yield* as(
          submitRevision({
            documentId,
            requestKey: randomUUID(),
            title: '检索手册',
            body,
            validTo,
          }),
        )
        const [job] = yield* db.executeRows<{ input: BuildKey }>(
          sql`SELECT input FROM outbox_events WHERE task_name='context-engine.build' AND subject_id=${buildId}`,
        )
        expect((yield* executeContextBuild(job!.input)).status).toBe('published')
        return documentId
      })
      const query = 'AB-431 如何核对交付？'
      const resolve = (
        text: string,
        retrieval?: RetrievalPolicy,
        options: { deadlineMs?: number; maxCandidates?: number; resilient?: boolean } = {},
      ) =>
        as(
          resolveWithPlan({ version: 1, task: 'lookup', query: text }, true, {
            resilient: true,
            ...options,
          }),
        ).pipe(Effect.provideService(ContextDatabase, { ...runtime, retrieval }))
      yield* Effect.gen(function* () {
        const noise = Array.from(
          { length: 50 },
          (_, i) => '## 条款 ' + i + '\nAB-4310 如何核对交付？',
        ).join('\n')
        yield* publish(noise)
        yield* publish(noise)
        const wanted = 'AB-431 独立确认。'
        const target = yield* publish(wanted)
        const hidden = yield* publish('AB-431 不可见的核对交付规则。')
        yield* db.executeRows(sql`UPDATE context_documents SET audience='roles' WHERE id=${hidden}`)
        const exact = yield* resolve(query)
        expect(exact.view.entries.map((e) => e.text)).toEqual([wanted])
        expect(exact.manifest.retrieval).toMatchObject({
          needs: 1,
          candidates: 1,
          fallback: false,
        })
        const comparison = yield* resolve('分别比较 AB-4310 和 AB-431 的差异', undefined, {
          maxCandidates: 2,
        })
        expect(comparison.manifest.retrieval).toMatchObject({ needs: 2, candidates: 2 })
        expect(comparison.view.entries.map((e) => e.text)).toEqual([
          expect.stringContaining('AB-4310'),
          wanted,
        ])
        const two = yield* as(
          assess({
            version: 2,
            task: 'lookup',
            query: 'AB-4310',
            aspects: ['AB-431'],
            budget: { rounds: 2, candidates: 2 },
          }),
        )
        expect(two.trace.map((t) => [t.reason, t.candidates])).toEqual([
          ['query', 1],
          ['aspect', 1],
        ])
        expect(two.evidence.map((e) => e.item.text)).toContain(wanted)
        const shouldNotRun = vi.fn<NonNullable<RetrievalPolicy['search']>>(async () => [1])
        const tooSmall = { capacity: 96, search: shouldNotRun }
        const strict = yield* resolve(query, tooSmall, { resilient: false })
        expect(strict.view).toMatchObject({ degraded: true, entries: [] })
        const overflow = yield* resolve(query, tooSmall)
        expect(overflow.view.entries).toEqual(exact.view.entries)
        expect(overflow.view.degraded).toBe(true)
        expect(overflow.replay).toBeUndefined()
        expect(overflow.manifest.stages).toContainEqual(
          expect.objectContaining({ stage: 'search', status: 'capacity' }),
        )
        const rewrite = vi.fn<NonNullable<RetrievalPolicy['rewrite']>>(() => [])
        for (const limit of [{ maxCandidates: 0 }, { deadlineMs: 0 }]) {
          const empty = yield* resolve(query, { ...tooSmall, rewrite }, limit)
          expect(empty.view).toMatchObject({ degraded: true, entries: [] })
          expect(empty.view.coverage[0]?.result).toEqual({ status: 'gap', reason: 'budget' })
          expect(empty.manifest.stages).toContainEqual(
            expect.objectContaining({ status: 'budget' }),
          )
        }
        expect(shouldNotRun).not.toHaveBeenCalled()
        expect(rewrite).not.toHaveBeenCalled()
        const alternate = yield* resolve('分别比较 AB-4310 和 AB-431 的差异', {
          capacity: 128,
          search: async (question, docs) =>
            docs.map((doc) => Array.from(new Set(question)).filter((c) => doc.includes(c)).length),
          rerank: async (_question, docs) => docs.map((doc) => 1 / (1 + doc.length)),
        })
        expect(alternate.view.entries[0]?.text).toBe(wanted)
        expect(alternate.manifest).toMatchObject({
          backend: 'adapter',
          reranker: 'adapter',
          retrieval: { fallback: false },
        })
        const observe = vi.fn<NonNullable<RetrievalPolicy['search']>>(async () => [1])
        const dense = vi.fn<NonNullable<RetrievalPolicy['dense']>>(async (_query, docs) =>
          docs.map(() => 1),
        )
        const failed = yield* resolve(query, {
          capacity: 128,
          search: observe,
          dense,
          minScore: 0.5,
        })
        expect(failed.view.entries).toEqual(exact.view.entries)
        expect(failed.view.degraded).toBe(true)
        expect(failed.manifest).toMatchObject({
          backend: 'adapter',
          retrieval: { fallback: true, candidates: 101, fusion: 'rrf' },
        })
        expect(ContextManifestSchema.safeParse(failed.manifest).success).toBe(true)
        expect(observe).toHaveBeenCalledOnce()
        expect(dense).toHaveBeenCalledOnce()
        expect(observe.mock.calls[0]![0]).toBe(query)
        expect(observe.mock.calls[0]![1].join('')).not.toContain('不可见')
        expect(dense.mock.calls[0]![1].join('')).not.toContain('不可见')
        expect(JSON.stringify(failed.manifest)).not.toContain(wanted)
        const skipped = yield* resolve(
          '分别比较 AB-4310 和 AB-431 的差异',
          { capacity: 128, rerank: async () => [Number.NaN] },
          { maxCandidates: 2 },
        )
        expect(skipped.view.entries).toEqual(comparison.view.entries)
        expect(skipped.manifest).toMatchObject({
          reranker: 'adapter',
          retrieval: { fallback: true },
        })
        const sizes: number[] = []
        const dynamic = yield* resolve('分别比较 AB-4310 和 AB-431 的差异', {
          capacity: 128,
          rerank: async (_text, docs) => {
            sizes.push(docs.length)
            return docs.map((_, i) => i)
          },
        })
        expect.soft(sizes).toEqual([16])
        expect.soft(dynamic.manifest.decisions[0]?.rerankScore).toBe(15)
        const capped = yield* resolve('AB-4310', {
          capacity: 3,
          rerank: async (_text, docs) => docs.map((_, i) => i),
        })
        expect(capped.manifest.decisions.filter((d) => d.rerankScore !== undefined)).toHaveLength(3)
        const emptyScore = yield* resolve('核对交付流程', {
          capacity: 128,
          search: async (_text, docs) => docs.map(() => 0),
        })
        expect.soft(emptyScore.view.entries.length).toBeGreaterThan(0)
        expect.soft(emptyScore.manifest.retrieval?.fallback).toBe(true)
        const revoked = yield* resolve(query, {
          capacity: 128,
          search: async () => {
            await harness.pg.query("UPDATE context_documents SET audience='roles' WHERE id=$1", [
              target,
            ])
            throw new Error('评分服务离线')
          },
        })
        expect(revoked.view).toMatchObject({ degraded: true, entries: [] })
        expect(revoked.manifest.retried).toBe(true)
        expect(revoked.replay).toBeUndefined()
        // 保持同一身份和发布指针，只有业务有效期在外部评分期间结束。
        const [clock] = yield* db.executeRows<{ until: string }>(
          sql`SELECT to_jsonb(clock_timestamp()+interval '2 seconds') AS until`,
        )
        const transient = 'TX-304 确认单过期'
        yield* publish(transient, clock!.until)
        let seen = false
        const expired = yield* resolve('TX-304', {
          capacity: 128,
          search: async (_query, documents) => {
            if (documents.some((d) => d.includes(transient))) {
              seen = true
              await harness.pg.query(
                'SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))',
                [clock!.until],
              )
            }
            return documents.map(() => 1)
          },
        })
        expect(seen).toBe(true)
        expect(expired.view.entries).toEqual([])
        expect(expired.manifest.retried).toBe(true)
        expect(expired.replay).toBeUndefined()
        const rows = Array.from({ length: 20 }, (_, i) => '## 分区 ' + i + '\n允许导出档案。')
        yield* publish([...rows, '## 最后核查条款\n禁止导出档案。补充说明。'].join('\n'))
        const conflict = yield* as(assess({ version: 2, task: 'lookup', query: '导出档案' }))
        expect.soft(conflict.status).toBe('conflict')
        expect.soft(conflict.blocked).toBe(true)
        expect.soft(conflict.extracts.map((e) => e.quote).join('')).toContain('禁止导出档案')
        const supplement = yield* publish('保管箱使用说明。')
        const ask = (rounds: number, query = '保管箱遗失怎么补办？') =>
          as(assess({ version: 2, task: 'lookup', query, budget: { rounds, candidates: 12 } }))
        const rescued = yield* ask(2)
        expect
          .soft(rescued.evidence)
          .toMatchObject([{ background: true, item: { text: '保管箱使用说明。' } }])
        expect.soft(rescued.trace.map((t) => t.reason)).toEqual(['query', 'related'])
        expect.soft(rescued.meter.fallback).toBe(true)
        expect(rescued.blocked).toBe(true)
        expect(rescued.meter.candidates).toBeLessThanOrEqual(12)
        expect((yield* ask(1)).evidence).toEqual([])
        expect((yield* ask(2, 'ST-901 保管箱遗失怎么补办？')).evidence).toEqual([])
        yield* db.executeRows(
          sql`UPDATE context_documents SET audience='roles' WHERE id=${supplement}`,
        )
        expect((yield* ask(2)).evidence).toEqual([])

        // 同一段长对话的首尾各有一个依据，中间的闲聊不应挤掉任一依据。
        const transcript = Effect.fnUntraced(function* (text: string) {
          const { documentId, collectionId } = yield* as(
            createDocument({ collectionName: randomUUID() }),
          )
          const { buildId } = yield* as(
            upload({
              documentId,
              title: '旅程',
              requestKey: randomUUID(),
              format: 'txt',
              base64: Buffer.from(text).toString('base64'),
            }),
          )
          const [job] = yield* db.executeRows<{ input: BuildKey }>(
            sql`SELECT input FROM outbox_events WHERE task_name='context-engine.build' AND subject_id=${buildId}`,
          )
          expect((yield* executeContextBuild(job!.input)).status).toBe('published')
          return { documentId, collectionId }
        })
        const chat = [
          'Ada: I packed a compass. 🧭',
          'Lee: Good idea!',
          ...Array.from({ length: 4 }, () => [
            'Ada: ' + 'I took the train. '.repeat(6),
            'Lee: ' + 'We went on foot. '.repeat(6),
          ]).flat(),
          'Ada: Did you bring the lantern?',
          'Lee: Yes, from the café.',
        ].join('\n')
        const { documentId, collectionId } = yield* transcript(chat)
        const packet = yield* as(
          assess({
            version: 2,
            task: 'multiHop',
            collectionIds: [collectionId],
            query: 'Who packed the compass and the lantern?',
            budget: { maxBytes: 485 },
          }),
        )
        expect(packet.evidence).toHaveLength(2)
        expect(packet.blocked).toBe(true)
        const quotes = packet.evidence.map(({ item }) => item.text).join(' ')
        expect(quotes).toContain('compass')
        expect(quotes).toContain('lantern')
        for (const { item } of packet.evidence) {
          const { range, source } = item.locations[0]!
          expect(Buffer.from(chat).subarray(range!.fromByte, range!.toByte).toString()).toBe(
            item.text,
          )
          expect(source?.regions[0]).toMatchObject({
            firstLine: range!.first,
            lastLine: range!.last,
          })
          expect(yield* as(readEvidence({ ref: item.ref }))).toEqual(item)
        }
        const ref = packet.evidence[0]!.item.ref
        const invalid = Buffer.from(
          JSON.stringify({ ...JSON.parse(Buffer.from(ref, 'base64url').toString()), turn: 15 }),
        ).toString('base64url')
        expect((yield* Effect.flip(as(readEvidence({ ref: invalid })))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        yield* db.executeRows(
          sql`UPDATE context_documents SET audience='roles' WHERE id=${documentId}`,
        )
        expect((yield* Effect.flip(as(readEvidence({ ref })))).code).toBe('UNPROCESSABLE_ENTITY')

        const mixed = yield* transcript(
          [
            'Ada: The compass needs insurance.',
            'Lee: How much?',
            'Ada: Rate 5%.',
            'Lee: OK.',
            'Ada: Rate 7%.',
            'Lee: Really?',
          ].join('\n'),
        )
        const disputed = yield* as(
          assess({
            version: 2,
            task: 'lookup',
            collectionIds: [mixed.collectionId],
            query: 'Who discussed the compass?',
          }),
        )
        expect(disputed.status).toBe('conflict')
        expect(disputed.blocked).toBe(true)
        expect(disputed.evidence.map(({ item }) => item.text).join(' ')).toMatch(/5%[\s\S]*7%/)
      }).pipe(Effect.provideService(ContextDatabase, runtime))
    }).pipe(Effect.provide(layer)),
  )
}, 30000)

it('精排按每对最高费用预留，扣除已结算的调用、历史、工具和输出，有未决费用时不追加', () => {
  const bill: Parameters<typeof fitsRetrieval>[0] = {
    input: { version: 2, task: 'lookup', query: '入库', budget: { maxCostCny: '0.02' } },
    calls: [
      {
        purpose: 'embed',
        input: 10,
        cached: 0,
        output: 0,
        model: 'Qwen/Qwen3-Embedding-8B',
        costCny: '0.0000028',
        elapsedMs: 1,
      },
    ],
    outstanding: 0n,
  }
  const allows = (pairs: number) => fitsRetrieval(bill, 'rerank', pairs, 200)
  expect(allows(2)).toBe(true)
  expect(allows(3)).toBe(false)
  bill.input.budget = { maxCostCny: '0.01835008' }
  expect(allows(2)).toBe(false)
  bill.input.budget = {
    maxCostCny: '1',
    maxTokens: 666,
    historyTokens: 30,
    toolTokens: 70,
    outputTokens: 100,
  }
  expect(allows(2)).toBe(true)
  bill.input.budget.maxTokens = 665
  expect(allows(2)).toBe(false)
  expect(allows(1)).toBe(true)
  bill.outstanding = 1n
  expect(allows(1)).toBe(false)
})
