import { hash, randomUUID } from 'node:crypto'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'

import { sql } from 'drizzle-orm'
import { Context, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Scope } from 'effect'
import { assert, expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import {
  extractionTarget,
  retrievalTarget,
  modelNames,
  ModelCallError,
  type ModelProvider,
} from '#infra/context-engine/models'
import type { ContextParser } from '#infra/context-engine/parse'
import { localRetrieval } from '#infra/context-engine/retrieval'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { modelInput } from '#shared/context-engine/assembly'
import { StepContextProvider } from '#shared/context-provider'
import { CreationReview } from '#shared/creation-binding'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentRequestContext } from '#shared/request-context'
import { historicalCsv } from '#testing/context-engine/csv-fixture'
import { identity, publishedHarness, roles } from '#testing/context-engine/published-harness'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/redis.stub'
import {
  ContextAssessmentSchema,
  ContextInspectOutputSchema,
  type ContextEvidence,
  type ContextAssessmentInput,
  ContextCatalogInputSchema,
  ContextCatalogSchema,
  ContextVersionsSchema,
  ContextViewSchema,
  ContextTraceOutputSchema,
} from '@verluma/contract'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'
import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import { contextDatabaseLayer, stepContextLayer } from './module.ts'
import {
  ContextAssembly,
  ContextBackend,
  ContextDatabase,
  ContextModels,
  type IndependentContext,
  lockDocument,
  withContextTransaction,
} from './ports.ts'
import { executeContextBuild, refreshSearchIndex } from './provisioning.ts'
import { checkDatabaseRoles } from './repo.ts'
import {
  ContextEngine,
  catalog,
  versions,
  setAudience,
  stageFile,
  upload,
  rebuild,
  traceQuery,
  setDocumentEnabled,
  inspectBuild,
  resolveWithPlan,
  createDocument,
  submitRevision,
  revokeRevision,
} from './service.ts'
import { createTasks } from './tasks.ts'

const withPublishedHarness = (test: Parameters<typeof publishedHarness>[0]) =>
  Effect.runPromise(publishedHarness(test))

const query = { version: 1, task: 'lookup', query: '导出' } as const
const intake = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const principal = yield* identity()
  const { as } = principal
  const { documentId, collectionId } = yield* as(createDocument({ collectionName: '全员制度' }))
  const input = {
    documentId,
    requestKey: randomUUID(),
    title: '第一版',
    body: '导出时请复核。\n例外😀\n',
  }
  for (const trace of ['fail-context-outbox', 'fail-context-audit']) {
    assert.equal(
      (yield* Effect.flip(as(submitRevision(input), trace))).code,
      'INTERNAL_SERVER_ERROR',
    )
    assert.lengthOf(
      yield* db.executeRows(sql`SELECT id FROM outbox_events WHERE trace_id=${trace}`),
      0,
    )
  }
  return { principal, documentId, collectionId, input }
})

const assertReplay = Effect.fnUntraced(function* (
  setup: Effect.Success<ReturnType<typeof intake>>,
) {
  const {
    principal: { as },
    input,
  } = setup
  const replay = yield* as(submitRevision(input))
  assert.include(replay, { publishSeq: '1', created: false })
  const conflict = yield* Effect.flip(as(submitRevision({ ...input, body: '改写原文' })))
  assert.equal(conflict.code, 'OPTIMISTIC_LOCK_CONFLICT')
  const db = yield* DbService
  const events = yield* db.executeRows<{ input: { workspaceId: string; buildId: string } }>(sql`
    SELECT input FROM outbox_events WHERE task_name='context-engine.build' AND subject_id=${replay.buildId}`)
  assert.lengthOf(events, 1)
  assert.isString(events[0]!.input.workspaceId)
  assert.equal(events[0]!.input.buildId, replay.buildId)
  const audit =
    yield* db.executeRows(sql`SELECT after_snapshot FROM audit_logs WHERE resource_id=${input.documentId}
    AND action='context-engine:submit'`)
  assert.deepEqual(audit, [{ after_snapshot: { ...replay, created: true } }])
  return events[0]!.input
})

const assertView = Effect.fnUntraced(function* (setup: Effect.Success<ReturnType<typeof intake>>) {
  const {
    principal: { as },
    input,
    collectionId,
  } = setup
  const view = yield* as(
    ContextEngine.resolve({ ...query, collectionIds: [collectionId], task: 'explainExport' }),
  )
  assert.deepEqual(ContextViewSchema.parse(view), view)
  assert.deepEqual(view.coverage[1]?.result, { status: 'gap', reason: 'notChecked' })
  assert.deepEqual(
    view.entries.map((e) => e.text),
    [input.body],
  )
  const first = view.entries[0]!
  assert.include(first.citations[0]!.anchor, {
    endOffset: Buffer.byteLength(input.body),
    endLine: 2,
  })
  const ref = first.citations[0]!.ref
  assert.deepEqual(yield* as(ContextEngine.open({ ref })), first)
  const bad = yield* Effect.flip(
    as(ContextEngine.resolve({ ...query, collectionIds: [collectionId, randomUUID()] })),
  )
  assert.equal(bad.code, 'DATA_SCOPE_DENIED')
  return ref
})

const app = process.env['VERLUMA_TEST_CONTEXT_DATABASE_URL']
const broker = process.env['VERLUMA_TEST_CONTEXT_BROKER_DATABASE_URL']
const token = process.env['VERLUMA_TEST_CONTEXT_HATCHET_TOKEN']

it('关闭上下文连接时不接受调用，缺少角色或混用账号时拒绝启动', async ({ onTestFinished }) => {
  const missing = await Effect.runPromise(Effect.flip(withContextTransaction(() => Effect.void)))
  expect(missing.code).toBe('UNPROCESSABLE_ENTITY')
  const invalid = [
    undefined,
    JSON.stringify({ ...roles, publisher: undefined }),
    JSON.stringify({ ...roles, source: roles.reader }),
    JSON.stringify({ ...roles, intake: 'ce-intake' }),
  ]
  const harness = await createPgliteTestHarness()
  onTestFinished(() => harness.close())
  const core = Layer.merge(harness.dbLayer, createHatchetStub(false).layer)
  await Promise.all(
    invalid.map(async (mapping) => {
      const config = contextDatabaseLayer({
        APP_ROLE: 'all',
        CONTEXT_DATABASE_URL: 'postgres://unused.invalid/context',
        CONTEXT_DATABASE_ROLES: mapping,
      })
      const result = await Effect.runPromise(
        Effect.scoped(Layer.build(config.pipe(Layer.provide(core)))).pipe(Effect.flip),
      )
      expect(result.message).toMatch(/上下文数据库/)
    }),
  )
}, 30000)

it.skipIf(!app || !broker || !token)(
  '独立账号、同键并发、Hatchet 重试、换版与撤销',
  async () => {
    vi.stubEnv('HATCHET_CLIENT_NAMESPACE', 'ce_' + randomUUID().replaceAll('-', ''))
    const core = Layer.mergeAll(
      DbService.layerPostgres(app!, { checkMigrations: true }),
      AuthzService.layer,
      HatchetService.layerLive({ token: token! }),
    )
    const runtime = ManagedRuntime.make(
      contextDatabaseLayer({
        APP_ROLE: 'all',
        CONTEXT_DATABASE_URL: broker,
        CONTEXT_DATABASE_ROLES: JSON.stringify(roles),
      }).pipe(Layer.provideMerge(core)),
    )
    const scope = Scope.makeUnsafe('sequential')
    try {
      const context = await runtime.context()
      const hatchet = Context.get(context, HatchetService)
      const db = Context.get(context, DbService)
      const runtimeDb = Context.get(context, ContextDatabase)!.db
      const swapped = { ...roles, reader: roles.intake, intake: roles.reader }
      expect(await runtime.runPromise(checkDatabaseRoles(db, runtimeDb, swapped))).toBe(false)
      expect(await runtime.runPromise(checkDatabaseRoles(db, db, roles))).toBe(false)
      expect(
        await runtime.runPromise(
          Effect.flip(db.executeRows(sql`SELECT body FROM context_revisions`)),
        ),
      ).toMatchObject({ why: expect.stringContaining('42501') })
      await runtime.runPromise(
        Scope.provide(
          hatchet.startWorker({
            workerName: 'context-it-' + randomUUID(),
            slots: 3,
            tasks: createTasks(),
            runtime,
            wideEventSink: { emit: () => Effect.void },
          }),
          scope,
        ),
      )
      const setup = await runtime.runPromise(intake())
      const {
        principal: { as },
        input,
      } = setup
      const results = await Promise.all(
        [0, 1].map(() => runtime.runPromise(as(submitRevision(input)))),
      )
      expect(results.filter((r) => r.created)).toHaveLength(1)
      expect(results[0]?.buildId).toEqual(results[1]?.buildId)
      await runtime.runPromise(assertReplay(setup))
      const search = () =>
        runtime
          .runPromise(as(ContextEngine.resolve(query)))
          .then((v) => v.entries.map((e) => e.text))
      await expect.poll(search, { timeout: 115000, interval: 1000 }).toEqual([input.body])
      const ref = await runtime.runPromise(assertView(setup))
      const validate = await runtime.runPromise(
        as(verifyStep('ce_app')).pipe(Effect.provide(stepContextLayer())),
      )
      // 独立连接模拟另一笔已持有文档与空间锁的变更。不得跨 Fiber 复用同一事务。
      const duringChange = await runtime.runPromise(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>()
          const saving = yield* Effect.forkChild(
            Deferred.await(ready).pipe(Effect.andThen(as(validate))),
          )
          return yield* withContextTransaction(() =>
            lockDocument(input.documentId).pipe(
              Effect.andThen(Deferred.succeed(ready, undefined)),
              Effect.andThen(Fiber.join(saving)),
            ),
          )
        }),
      )
      expect(duringChange).toBe(false)
      expect(await runtime.runPromise(as(validate))).toBe(true)
      const second = { ...input, requestKey: randomUUID(), body: '新版导出条件' }
      const next = await runtime.runPromise(as(submitRevision(second)))
      expect(next.publishSeq).toBe('2')
      await expect.poll(search, { timeout: 20000, interval: 200 }).toEqual([second.body])
      expect(await runtime.runPromise(as(validate))).toBe(false)
      expect((await runtime.runPromise(Effect.flip(as(ContextEngine.open({ ref }))))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      expect(
        await runtime.runPromise(
          as(revokeRevision({ documentId: input.documentId, revisionId: next.revisionId })),
        ),
      ).toEqual({ revoked: true })
      expect(await search()).toEqual([])
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      await runtime.dispose()
      vi.unstubAllEnvs()
    }
  },
  170000,
)

const verifyStep = Effect.fnUntraced(function* (role: string) {
  const step = yield* (yield* StepContextProvider)!.check({ query: '导出', budgetMs: 3000 })
  assert.equal(step.state, 'evidence')
  assert.isDefined(step.proof)
  assert.notInclude(step.proof, '导出')
  assert.notInclude(step.proof, step.ref!)
  const input = { generation: step.generation!, proof: step.proof!, lock: false }
  const provider = (yield* CreationReview)!
  assert.isTrue(yield* provider.validate(input))
  assert.isFalse(yield* provider.validate({ ...input, generation: '别的查询' }))
  assert.isFalse(yield* provider.validate({ ...input, proof: '{' }))
  assert.isFalse(
    yield* provider.validate(input).pipe(
      Effect.provideService(ContextAssembly, {
        statements: { version: '另一版', plan: () => undefined },
      }),
    ),
  )
  const validate = provider.withTransaction!(
    Effect.gen(function* () {
      const ok = yield* provider.validate({ ...input, lock: true })
      const db = yield* DbService
      const [identity] = yield* db.executeRows(sql`SELECT current_user AS role,
        has_column_privilege(current_user,'public.context_revisions','body','SELECT') AS exposed`)
      assert.deepEqual(identity, { role, exposed: false })
      return ok
    }),
  )
  assert.isTrue(yield* validate)
  // 普通池构建过的审计与幂等服务必须重绑。若跨连接，两条记录会在外层回滚后残留。
  const key = randomUUID()
  const rollback = provider.withTransaction!(
    Effect.gen(function* () {
      assert.isTrue(yield* provider.validate({ ...input, lock: true }))
      yield* (yield* IdempotencyService).execute(
        { scope: 'step-review', key, payload: {} },
        Effect.succeed({ status: 200, body: {} }),
      )
      yield* (yield* AuditService).record('context_document', {
        action: 'context-engine:set-enabled',
        resourceId: key,
      })
      return yield* Effect.fail('rollback')
    }),
  ).pipe(Effect.provide([AuditService.layerLive, IdempotencyService.layer]))
  assert.equal(yield* Effect.flip(rollback), 'rollback')
  const db = yield* DbService
  assert.isEmpty(yield* db.executeRows(sql`SELECT 1 FROM audit_logs WHERE resource_id=${key}`))
  assert.isEmpty(yield* db.executeRows(sql`SELECT 1 FROM idempotency_keys WHERE key=${key}`))
  return validate
})

it('正式迁移、双级受众、范围、会话与功能权限逐次复核', async () => {
  const harness = await createPgliteTestHarness()
  const local = { ...roles, app: 'app_user' }
  const stub = createHatchetStub(false)
  try {
    await harness.pg.exec(`CREATE ROLE ce_source; CREATE ROLE ce_reader; CREATE ROLE ce_revoker;
      CREATE ROLE ce_intake; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;
      ALTER TABLE outbox_events ADD CHECK (trace_id IS DISTINCT FROM 'fail-context-outbox');
      ALTER TABLE audit_logs ADD CHECK (trace_id <> 'fail-context-audit');`)
    await harness.pg.exec(contextRoleSql(local, null))
    const layer = Layer.mergeAll(harness.dbLayer, AuthzService.layer, stub.layer, redisLayerStub())
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const setup = yield* intake()
        const {
          principal: { id, as, role, sessionId },
          input,
          documentId,
        } = setup
        expect(yield* db.executeRows(sql`SELECT id FROM context_revisions`)).toEqual([])
        const first = yield* as(submitRevision(input))
        expect(first.created).toBe(true)
        const inspect = (includeChunks = false) =>
          inspectBuild({ documentId, buildId: first.buildId, includeChunks })
        expect(yield* as(inspect())).toMatchObject({
          revisionId: first.revisionId,
          state: 'requested',
          parse: { status: 'pending', attempt: 0 },
          index: { status: 'pending', attempt: 0 },
          chunks: [],
        })
        expect((yield* Effect.flip(as(inspect(true)))).code).toBe('UNPROCESSABLE_ENTITY')
        const key = yield* assertReplay(setup)
        expect(yield* executeContextBuild(key)).toEqual({ status: 'published' })
        const ref = yield* assertView(setup)
        const validate = yield* as(verifyStep('app_user')).pipe(Effect.provide(stepContextLayer()))
        const other = yield* identity()
        expect(yield* other.as(validate)).toBe(false)
        const later = randomUUID()
        yield* db.executeRows(sql`INSERT INTO "session"(id,user_id,token,expires_at) VALUES
          (${later},${id},${randomUUID()},clock_timestamp()+interval '1 hour')`)
        expect(
          yield* as(
            validate.pipe(
              Effect.updateService(
                CurrentRequestContext,
                (ctx) => ctx && { ...ctx, sessionId: later },
              ),
            ),
          ),
        ).toBe(false)
        yield* db.executeRows(sql`UPDATE roles SET data_scope='ALL' WHERE id=${role}`)
        expect(yield* as(validate)).toBe(false)
        yield* db.executeRows(sql`UPDATE roles SET data_scope='SELF_ONLY' WHERE id=${role}`)
        expect(yield* as(validate)).toBe(true)
        expect((yield* Effect.flip(other.as(inspect()))).code).toBe('DATA_SCOPE_DENIED')
        expect(yield* as(inspect(true))).toMatchObject({
          state: 'current',
          parse: { status: 'done' },
          index: { status: 'done' },
          chunks: [{ ordinal: 0, entry: { text: input.body, citations: [{ ref }] } }],
        })
        const update = (enabled: boolean) => setDocumentEnabled({ documentId, enabled })
        expect((yield* Effect.flip(other.as(update(false)))).code).toBe('DATA_SCOPE_DENIED')
        yield* Effect.flip(as(update(false), 'fail-context-audit'))
        expect((yield* as(inspect())).state).toBe('current')
        yield* as(update(false))
        yield* as(update(false))
        expect((yield* as(inspect())).state).toBe('withdrawn')
        expect((yield* as(ContextEngine.resolve(query))).entries).toEqual([])
        expect((yield* Effect.flip(as(ContextEngine.open({ ref })))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        yield* as(update(true))
        expect(yield* as(validate)).toBe(false)
        expect(
          yield* db.executeRows(
            sql`SELECT after_snapshot FROM audit_logs WHERE action='context-engine:set-enabled'`,
          ),
        ).toHaveLength(2)
        const comparisonInput = {
          request: { ...query, maxInputTokens: 64 },
          compare: { left: 'ranked', right: 'layered', rightBytes: 8192 },
        } as const
        const compared = ContextTraceOutputSchema.parse(yield* as(traceQuery(comparisonInput)))
        expect(compared.replayId).toBeUndefined()
        expect(compared.manifest).toMatchObject({
          assembly: 'ranked',
          decisions: [{ position: 1, level: 'budget' }],
        })
        expect(compared.view.entries).toHaveLength(0)
        expect(compared.comparison?.manifest).toMatchObject({
          assembly: 'layered',
          decisions: [{ position: 1, delivered: 1, level: 'full' }],
        })
        expect(compared.comparison?.view.entries[0]?.text).toBe(input.body)
        expect(compared.comparison?.manifest.stages.filter((s) => s.stage !== 'compile')).toEqual(
          compared.manifest.stages.filter((s) => s.stage !== 'compile'),
        )
        expect(
          (yield* Effect.flip(
            as(
              traceQuery({
                ...comparisonInput,
                compare: { ...comparisonInput.compare, rightBytes: 1 },
              }),
            ),
          )).code,
        ).toBe('UNPROCESSABLE_ENTITY')
        const capture = yield* as(traceQuery({ request: query }))
        const replay = { request: query, replayId: capture.replayId! }
        expect(replay.replayId).toBeTruthy()
        expect((yield* Effect.flip(other.as(traceQuery(replay)))).code).toBe('UNPROCESSABLE_ENTITY')
        expect((yield* as(traceQuery(replay))).view.entries).toEqual(capture.view.entries)
        expect((yield* Effect.flip(as(traceQuery(replay)))).code).toBe('UNPROCESSABLE_ENTITY')
        const blocked = yield* as(traceQuery({ request: query }))
        const controlled = yield* as(resolveWithPlan(query, true))
        expect(controlled.manifest.decisions).toMatchObject([
          { rank: 1, position: 1, level: 'full' },
        ])
        const trace = JSON.stringify(controlled.manifest)
        for (const secret of [
          input.body,
          input.title,
          query.query,
          documentId,
          first.revisionId,
          ref,
          sessionId,
        ]) {
          expect(trace).not.toContain(secret)
        }
        expect((yield* Effect.flip(other.as(controlled.replay!(query)))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        expect(
          (yield* Effect.flip(as(controlled.replay!({ ...query, maxInputTokens: 64 })))).code,
        ).toBe('UNPROCESSABLE_ENTITY')
        expect((yield* as(controlled.replay!(query))).entries).toEqual(controlled.view.entries)
        expect((yield* Effect.flip(as(controlled.replay!(query)))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        const beforeRestrict = yield* as(resolveWithPlan(query, true))
        const live = (yield* ContextDatabase)!
        const adapter = localRetrieval('{}')
        const withBackend = (search: NonNullable<typeof adapter.search>) =>
          Effect.provideService(as(resolveWithPlan(query, true)), ContextDatabase, {
            ...live,
            retrieval: { ...adapter, search },
          })
        const failed = yield* withBackend(async () => {
          throw new Error('检索超时')
        })
        expect(failed.view).toMatchObject({
          entries: [],
          degraded: true,
          coverage: [{ result: { status: 'gap', reason: 'unavailable' } }],
        })
        expect(failed.manifest.stages).toContainEqual(
          expect.objectContaining({ stage: 'search', status: 'timeout' }),
        )
        expect(failed.replay).toBeUndefined()
        const observer = vi.fn<NonNullable<typeof adapter.search>>(async () => [1])
        expect((yield* withBackend(observer)).view.entries).toEqual(controlled.view.entries)
        expect(observer.mock.calls).toHaveLength(1)
        expect((yield* Effect.flip(other.as(submitRevision(input)))).code).toBe('DATA_SCOPE_DENIED')
        yield* db.executeRows(
          sql`UPDATE context_documents SET audience='roles' WHERE id=${documentId}`,
        )
        expect((yield* as(inspect())).chunks).toEqual([])
        expect((yield* Effect.flip(as(inspect(true)))).code).toBe('UNPROCESSABLE_ENTITY')
        expect(
          (yield* Effect.flip(as(traceQuery({ request: query, replayId: blocked.replayId! }))))
            .code,
        ).toBe('UNPROCESSABLE_ENTITY')
        expect((yield* Effect.flip(as(beforeRestrict.replay!(query)))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        expect((yield* withBackend(observer)).view.entries).toEqual([])
        expect(observer.mock.calls).toHaveLength(1)
        expect((yield* as(ContextEngine.resolve(query))).entries).toEqual([])
        yield* db.executeRows(sql`INSERT INTO context_document_targets(workspace_id,document_id,audience,target_id)
        VALUES (${key.workspaceId},${documentId},'roles',${role})`)
        expect((yield* as(ContextEngine.open({ ref }))).text).toBe(input.body)
        expect((yield* other.as(ContextEngine.resolve(query))).entries).toEqual([])
        yield* db.executeRows(sql`UPDATE context_collections SET audience='departments'`)
        expect((yield* Effect.flip(as(ContextEngine.open({ ref })))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        if (hasDepartmentScope) {
          const dept = randomUUID()
          const external = randomUUID()
          yield* db.executeRows(
            sql`INSERT INTO departments(id,name,code) VALUES (${dept},'资料部',${dept})`,
          )
          yield* db.executeRows(
            sql`INSERT INTO user_departments(user_id,department_id) VALUES (${id},${dept})`,
          )
          yield* db.executeRows(sql`INSERT INTO context_collection_targets(workspace_id,collection_id,audience,target_id)
            VALUES (${key.workspaceId},${setup.collectionId},'departments',${dept})`)
          assert.equal((yield* as(ContextEngine.open({ ref }))).text, input.body)
          yield* db.executeRows(
            sql`INSERT INTO roles(id,name,code,permissions) VALUES (${external},'临时受众',${external},'{}')`,
          )
          yield* db.executeRows(sql`INSERT INTO user_roles(user_id,role_id,department_id,source,source_id,expires_at)
            VALUES (${id},${external},${dept},'sync','external',clock_timestamp()+interval '1 hour')`)
          // 用数据库语句时点模拟锁等待中授权到期，避免依赖定时器的精度。
          yield* db.withTransaction(
            Effect.gen(function* () {
              yield* db.executeRows(sql`SELECT id FROM "user" WHERE id=${id} FOR SHARE`)
              const audience = () =>
                reauthorizeLockedActor(id, 'context:read').pipe(
                  Effect.map((actor) => actor.roles.some((r) => r.id === external)),
                )
              assert.isTrue(yield* audience())
              yield* db.executeRows(
                sql`UPDATE user_roles SET expires_at=statement_timestamp() WHERE role_id=${external}`,
              )
              assert.isFalse(yield* audience())
            }),
          )
          yield* db.executeRows(sql`DELETE FROM user_roles WHERE role_id=${external}`)
          yield* db.executeRows(sql`DELETE FROM user_departments WHERE user_id=${id}`)
          assert.isEmpty((yield* as(ContextEngine.resolve(query))).entries)
          yield* db.executeRows(sql`DELETE FROM context_collection_targets WHERE target_id=${dept}`)
        }
        yield* db.executeRows(sql`UPDATE context_collections SET audience='all'`)
        // 第一次查询提交后插入并发布下一个版本，复读和补位仍使用请求时点。
        const runtime = (yield* ContextDatabase)!
        const services = yield* Effect.context<DbService | HatchetService | AuthzService>()
        const duringRead = (
          change: Effect.Effect<unknown, unknown, DbService | HatchetService | AuthzService>,
        ) => {
          let calls = 0
          const wrapped: DbServiceShape = {
            ...db,
            withTransaction: (effect, options) =>
              db
                .withTransaction(effect, options)
                .pipe(
                  Effect.tap(() =>
                    ++calls === 1
                      ? change.pipe(Effect.provide(services), Effect.orDie)
                      : Effect.void,
                  ),
                ),
          }
          return as(ContextEngine.resolve(query)).pipe(
            Effect.provideService(ContextDatabase, { ...runtime, db: wrapped }),
          )
        }
        const publish = (body: string) =>
          Effect.gen(function* () {
            const { buildId } = yield* as(
              submitRevision({ ...input, body, requestKey: randomUUID() }),
            )
            yield* executeContextBuild({ ...key, buildId })
          })
        // 独立文档只参加复验用例。精排读取之后撤销其中一篇，最终交付必须整轮重查。
        const aux = yield* as(createDocument({ collectionId: setup.collectionId }))
        const extra = yield* as(
          submitRevision({
            documentId: aux.documentId,
            title: '复核',
            body: '复核后归档。',
            requestKey: randomUUID(),
          }),
        )
        yield* executeContextBuild({ ...key, buildId: extra.buildId })
        const pair = { ...query, query: '复核' }
        const localDense = vi.fn<NonNullable<typeof adapter.dense>>(async (_q, docs) =>
          docs.map(() => 1),
        )
        const localRerank = vi.fn<NonNullable<typeof adapter.rerank>>(async (_q, docs) =>
          docs.map(() => 1),
        )
        const unconfigured = yield* as(
          ContextEngine.assess({
            version: 2,
            task: 'lookup',
            query: pair.query,
            cloudRetrieval: 'qwen-rerank',
            budget: { maxCostCny: '0.4' },
          }),
        ).pipe(
          Effect.provideService(ContextDatabase, {
            ...live,
            retrieval: { ...adapter, dense: localDense, rerank: localRerank },
          }),
        )
        expect(unconfigured.gaps).toContain('externalDisabled')
        expect(unconfigured.meter.calls).toEqual([])
        expect([localDense.mock.calls.length, localRerank.mock.calls.length]).toEqual([0, 0])
        const withRerank = (
          rerank: NonNullable<typeof adapter.rerank>,
          database: DbServiceShape = db,
        ) =>
          Effect.provideService(as(resolveWithPlan(pair, true)), ContextDatabase, {
            ...live,
            db: database,
            retrieval: { ...adapter, rerank },
          })
        const failure = yield* withRerank(async () => {
          throw new Error('检索超时')
        })
        expect(failure.view.entries).toEqual([])
        expect(failure.view.coverage[0]?.result).toEqual({ status: 'gap', reason: 'unavailable' })
        expect(failure.manifest.stages).toContainEqual(
          expect.objectContaining({ stage: 'rerank', status: 'timeout' }),
        )
        const rerank = vi.fn<NonNullable<typeof adapter.rerank>>(async () => [1, 2])
        const ranked = yield* withRerank(rerank)
        expect(ranked.manifest.decisions.map((d) => d.rank)).toEqual([2, 1])
        let transactions = 0
        const afterScoreRead: DbServiceShape = {
          ...db,
          withTransaction: (effect, options) =>
            db.withTransaction(effect, options).pipe(
              Effect.tap(() =>
                ++transactions === 2
                  ? as(
                      revokeRevision({
                        documentId: aux.documentId,
                        revisionId: extra.revisionId,
                      }),
                    ).pipe(Effect.provide(services), Effect.orDie)
                  : Effect.void,
              ),
            ),
        }
        const changed = yield* withRerank(rerank, afterScoreRead)
        expect(changed.view.entries.map((e) => e.text)).toEqual([input.body])
        expect(changed.manifest.retried).toBe(true)
        expect(changed.replay).toBeUndefined()
        expect((yield* Effect.flip(as(ranked.replay!(pair)))).code).toBe('UNPROCESSABLE_ENTITY')
        const beforeReplace = yield* as(resolveWithPlan(query, true))
        const replacement = yield* duringRead(publish('导出规则第二版'))
        expect(replacement.entries.map((row) => row.text)).toEqual(['导出规则第二版'])
        expect(replacement.degraded).toBe(true)
        expect((yield* as(inspect())).state).toBe('superseded')
        expect((yield* Effect.flip(as(inspect(true)))).code).toBe('UNPROCESSABLE_ENTITY')
        expect((yield* Effect.flip(as(beforeReplace.replay!(query)))).code).toBe(
          'UNPROCESSABLE_ENTITY',
        )
        yield* db.executeRows(sql`CREATE FUNCTION fixture_valid_from() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN NEW.valid_from := clock_timestamp(); RETURN NEW; END $$`)
        yield* db.executeRows(sql`CREATE TRIGGER fixture_valid_from BEFORE INSERT ON context_revisions
          FOR EACH ROW EXECUTE FUNCTION fixture_valid_from()`)
        const future = yield* duringRead(publish('导出规则第三版'))
        expect(future.entries).toEqual([])
        expect(future.coverage[0]?.result).toEqual({ status: 'gap', reason: 'unavailable' })
        expect((yield* as(ContextEngine.resolve(query))).entries[0]?.text).toBe('导出规则第三版')
        const denied = yield* Effect.flip(
          duringRead(
            db.executeRows(
              sql`UPDATE roles SET permissions=ARRAY['context:write'] WHERE id=${role}`,
            ),
          ),
        )
        expect(denied.code).toBe('FORBIDDEN')
        expect((yield* as(inspect())).chunks).toEqual([])
        expect((yield* Effect.flip(as(inspect(true)))).code).toBe('FORBIDDEN')
        expect((yield* Effect.flip(as(ContextEngine.resolve(query)))).code).toBe('FORBIDDEN')
        yield* db.executeRows(
          sql`UPDATE roles SET permissions=ARRAY['context:read'] WHERE id=${role}`,
        )
        expect((yield* Effect.flip(as(inspect()))).code).toBe('FORBIDDEN')
        expect(
          (yield* Effect.flip(as(revokeRevision({ documentId, revisionId: first.revisionId }))))
            .code,
        ).toBe('FORBIDDEN')
        yield* db.executeRows(sql`DELETE FROM "session" WHERE id=${sessionId} AND user_id=${id}`)
        expect((yield* Effect.flip(as(ContextEngine.open({ ref })))).code).toBe('UNAUTHORIZED')
      }).pipe(
        Effect.provide(
          Layer.effect(
            ContextDatabase,
            Effect.map(DbService, (db: DbServiceShape) => ({
              db,
              roles: local,
              wakeup: () => Effect.void,
            })),
          ).pipe(Layer.provideMerge(layer)),
        ),
      ),
    )
  } finally {
    await harness.close()
  }
}, 30000)

it('目录先按授权后的标题和集合名搜索，再以最后一条命中的文档分页', async () => {
  expect(ContextCatalogInputSchema.safeParse({ limit: 1, keyword: ' ' }).success).toBe(false)
  expect(ContextCatalogInputSchema.safeParse({ limit: 1, keyword: 'a'.repeat(201) }).success).toBe(
    false,
  )
  expect(ContextCatalogInputSchema.safeParse({ limit: 1, keyword: 'a\0' }).success).toBe(false)
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as, role, id } = yield* identity()
      const other = yield* identity()
      const empty = yield* as(createDocument({ collectionName: '普通集合' }))
      const first = yield* as(createDocument({ collectionName: 'Ops_% 手册' }))
      yield* as(createDocument({ collectionId: first.collectionId }))
      yield* db.executeRows(sql`INSERT INTO context_documents(workspace_id,id,collection_id,owner_id,classification)
        SELECT workspace_id, ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
          id,${id},'internal' FROM context_collections CROSS JOIN generate_series(1,520) n
        WHERE id=${empty.collectionId}`)
      const search = ContextCatalogInputSchema.parse({ limit: 1, keyword: '  oPs_%  ' })
      const initial = yield* as(catalog(search))
      expect(initial.rows).toEqual([])
      expect(initial.next).toBeTruthy()
      const page = yield* as(catalog({ ...search, after: initial.next }))
      expect(page.rows).toHaveLength(1)
      expect(page.rows[0]?.collectionId).toBe(first.collectionId)
      expect(page.next).toBe(page.rows[0]?.documentId)
      const next = yield* as(catalog({ ...search, after: page.next }))
      expect(next.rows).toHaveLength(1)
      expect(next.rows[0]?.documentId).not.toBe(page.next)
      expect(next.next).toBeUndefined()
      expect((yield* as(catalog({ ...search, collectionId: empty.collectionId }))).rows).toEqual([])
      expect((yield* other.as(catalog(search))).rows).toEqual([])
      yield* db.executeRows(
        sql`UPDATE roles SET permissions=ARRAY['context:write'] WHERE id=${role}`,
      )
      expect(
        (yield* as(catalog({ limit: 5, keyword: '%', after: initial.next }))).rows,
      ).toHaveLength(2)
      yield* db.executeRows(
        sql`UPDATE context_collections SET owner_id=${other.id} WHERE id=${first.collectionId}`,
      )
      expect((yield* as(catalog({ ...search, after: initial.next }))).rows).toEqual([])
    }),
  )
}, 30000)

it('原件、分片、受众、管理范围及重建回滚使用真实迁移并隔离原件读取', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as, role } = yield* identity()
      const other = yield* identity()
      const { documentId } = yield* as(createDocument({ collectionName: '试验文件' }))
      const [space] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const publish = (receipt: { buildId: string }) =>
        executeContextBuild({ ...space!, buildId: receipt.buildId })
      const list = () => as(catalog({ limit: 10 }))
      const history = () => as(versions({ limit: 10, documentId }))
      expect((yield* list()).rows[0]?.state).toBe('empty')
      expect((yield* other.as(catalog({ limit: 10 }))).rows).toEqual([])
      expect((yield* Effect.flip(other.as(versions({ documentId, limit: 10 })))).code).toBe(
        'DATA_SCOPE_DENIED',
      )
      const csv = Buffer.from('货物,数量（台）\r\n水泵,42\r\n叉车,13\r\n')
      const input = {
        title: '设备盘点',
        documentId,
        requestKey: randomUUID(),
        format: 'csv' as const,
        base64: csv.toString('base64'),
      }
      expect((yield* list()).formats).toEqual(['txt', 'md'])
      expect((yield* Effect.flip(as(upload(input)))).code).toBe('UNPROCESSABLE_ENTITY')
      const first = yield* as(upload(input).pipe(historicalCsv(2, [1, 1, 1])))
      expect((yield* as(upload(input))).created).toBe(false)
      const sameFile = {
        title: input.title,
        documentId,
        requestKey: input.requestKey,
        format: input.format,
        size: csv.length,
        sha256: hash('sha256', csv),
      }
      expect(yield* as(upload(sameFile))).toEqual({ ...first, created: false })
      expect((yield* Effect.flip(as(upload({ ...input, title: '别的标题' })))).code).toBe(
        'OPTIMISTIC_LOCK_CONFLICT',
      )
      expect((yield* list()).rows[0]?.state).toBe('building')
      expect(yield* publish(first)).toEqual({ status: 'published' })
      expect(ContextCatalogSchema.parse(yield* list()).rows[0]).toMatchObject({
        state: 'active',
        title: '设备盘点',
      })
      const byTitle = () => as(catalog({ limit: 1, keyword: '备盘' }))
      expect((yield* byTitle()).rows[0]?.documentId).toBe(documentId)
      const stored = yield* db.executeRows(
        sql`SELECT encode(source_bytes,'base64') AS value FROM context_revisions`,
      )
      expect(stored).toEqual([{ value: input.base64 }])
      const separate = yield* db.executeRows(
        sql`SELECT has_column_privilege('ce_reader','context_revisions','source_bytes','SELECT') AS exposed`,
      )
      expect(separate).toEqual([{ exposed: false }])
      const view = yield* as(ContextEngine.resolve({ ...query, query: '水泵' }))
      const row = ContextViewSchema.parse(view).entries[0]!
      expect(row.text).toContain('42')
      expect(row.citations.flatMap((c) => c.source?.regions ?? [])).toContainEqual(
        expect.objectContaining({ kind: 'cells', sheet: 'CSV', startRow: 2 }),
      )
      const old = { ref: row.citations[0]!.ref }
      expect((yield* as(ContextEngine.open(old))).text).toEqual(row.text)
      const details = ContextVersionsSchema.parse(yield* history())
      expect(details.rows[0]?.releasedAt).toBeTruthy()
      expect(details.audiences).toBeUndefined()
      yield* db.executeRows(
        sql`UPDATE roles SET permissions=array_append(permissions,'context:share') WHERE id=${role}`,
      )
      const version = (yield* history()).audiences!.version
      const narrow = {
        level: 'collection' as const,
        documentId,
        expected: version,
        audience: { mode: 'roles' as const, ids: [other.role] },
      }
      const restricted = yield* as(setAudience(narrow))
      expect((yield* byTitle()).rows).toEqual([])
      expect((yield* list()).rows[0]?.title).toBeNull()
      expect((yield* Effect.flip(as(ContextEngine.open(old)))).code).toBe('UNPROCESSABLE_ENTITY')
      expect((yield* other.as(ContextEngine.open(old))).text).toBe(row.text)
      expect((yield* Effect.flip(as(setAudience(narrow)))).code).toBe('OPTIMISTIC_LOCK_CONFLICT')
      const blocked = yield* as(
        setAudience({
          level: 'document',
          documentId,
          expected: restricted.version,
          audience: { mode: 'roles', ids: [] },
        }),
      )
      expect((yield* Effect.flip(other.as(ContextEngine.open(old)))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      const shared = yield* as(
        setAudience({
          level: 'collection',
          documentId,
          expected: blocked.version,
          audience: { mode: 'all' },
        }),
      )
      expect((yield* Effect.flip(as(ContextEngine.open(old)))).code).toBe('UNPROCESSABLE_ENTITY')
      yield* as(
        setAudience({
          level: 'document',
          documentId,
          expected: shared.version,
          audience: { mode: 'inherit' },
        }),
      )
      const bytes = Buffer.from('# 盘点清单\n\n水泵使用备用标准。\n')
      const staged = {
        documentId,
        requestKey: randomUUID(),
        format: 'md' as const,
        title: '新版本',
        size: bytes.length,
        sha256: hash('sha256', bytes),
      }
      const { size, sha256, requestKey } = staged
      const part = {
        documentId,
        size,
        sha256,
        requestKey,
        index: 0,
        base64: bytes.toString('base64'),
      }
      expect((yield* Effect.flip(as(upload(staged)))).code).toBe('UNPROCESSABLE_ENTITY')
      expect((yield* Effect.flip(other.as(stageFile(part)))).code).toBe('DATA_SCOPE_DENIED')
      expect(
        (yield* Effect.flip(as(stageFile({ ...part, base64: csv.toString('base64') })))).code,
      ).toBe('VALIDATION_ERROR')
      yield* as(stageFile({ ...part, base64: Buffer.alloc(size).toString('base64') }))
      expect((yield* Effect.flip(as(upload(staged)))).code).toBe('UNPROCESSABLE_ENTITY')
      yield* as(stageFile(part))
      const next = yield* as(upload(staged))
      expect(yield* publish(next)).toEqual({ status: 'published' })
      expect(yield* as(upload(staged))).toEqual({ ...next, created: false })
      expect(
        yield* as(
          upload({
            documentId,
            requestKey,
            title: staged.title,
            format: staged.format,
            base64: part.base64,
          }),
        ),
      ).toEqual({ ...next, created: false })
      expect((yield* Effect.flip(as(ContextEngine.open(old)))).code).toBe('UNPROCESSABLE_ENTITY')
      const rollback = {
        documentId,
        requestKey: randomUUID(),
        buildId: first.buildId,
        expectedBuildId: next.buildId,
      }
      const third = yield* as(rebuild(rollback))
      expect(third.revisionId).toBe(first.revisionId)
      expect(yield* publish(third)).toEqual({ status: 'published' })
      expect(yield* as(rebuild(rollback))).toEqual({ ...third, created: false })
      expect(
        (yield* Effect.flip(as(rebuild({ ...rollback, requestKey: randomUUID() })))).code,
      ).toBe('OPTIMISTIC_LOCK_CONFLICT')
      expect((yield* list()).rows[0]?.title).toBe(input.title)
      expect((yield* history()).rows.map((v) => v.publishSeq)).toEqual(['3', '2', '1'])
      const page = yield* as(versions({ limit: 1, documentId }))
      const older = yield* as(versions({ limit: 1, documentId, before: page.next }))
      expect(older.latestBuildId).toBe(third.buildId)
      expect(older.rows[0]).toMatchObject({ active: false, eligible: true, latest: false })
      expect(page.next).toBe('3')
      expect(
        (yield* as(versions({ limit: 1, documentId, before: page.next }))).rows[0]?.buildId,
      ).toBe(next.buildId)
      yield* as(revokeRevision({ documentId, revisionId: first.revisionId }))
      expect((yield* list()).rows[0]?.state).toBe('withdrawn')
      expect((yield* history()).rows[0]).toMatchObject({
        revoked: true,
        active: false,
        eligible: false,
      })
      yield* as(setDocumentEnabled({ documentId, enabled: false }))
      expect((yield* history()).rows.every((v) => !v.eligible && !v.active)).toBe(true)
      yield* as(setDocumentEnabled({ documentId, enabled: true }))
      expect(
        (yield* Effect.flip(
          as(rebuild({ ...rollback, requestKey: randomUUID(), expectedBuildId: third.buildId })),
        )).code,
      ).toBe('UNPROCESSABLE_ENTITY')
      const log = yield* db.executeRows(
        sql`SELECT after_snapshot FROM audit_logs WHERE resource_type='context_document'`,
      )
      expect(log.length).toBeGreaterThan(5)
      expect(JSON.stringify(log)).not.toContain('水泵')
      expect(JSON.stringify(log)).not.toContain(input.base64)
    }),
  )
}, 30_000)

it('公告草稿的操作规范换成主题相同的待批记录，旧凭据失效且不能签发新凭据', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const { as } = yield* identity()
      const { documentId } = yield* as(createDocument({ collectionName: '公告规范' }))
      const [workspace] = yield* (yield* DbService).executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const publish = Effect.fnUntraced(function* (body: string) {
        const { buildId } = yield* as(
          submitRevision({
            documentId,
            requestKey: randomUUID(),
            title: '公告草稿保存规范',
            body,
          }),
        )
        expect(yield* executeContextBuild({ ...workspace!, buildId })).toEqual({
          status: 'published',
        })
      })
      const check = as(
        (yield* StepContextProvider)!.check({
          query: '公告草稿创建规范',
          readings: ['公告', '草稿'],
          budgetMs: 3000,
        }),
      )
      yield* publish('公告草稿保存前请核实受众。')
      const first = yield* check
      assert.isDefined(first.proof)
      const validate = as(
        (yield* CreationReview)!.validate({
          generation: first.generation!,
          proof: first.proof,
          lock: false,
        }),
      )
      assert.isTrue(yield* validate)
      yield* publish('公告草稿共 3 条。允许新增公告草稿，尚待审批。')
      assert.isFalse(yield* validate)
      const next = yield* check
      expect(next.state).not.toBe('evidence')
      expect(next.proof).toBeUndefined()
      expect(next.ref).toBeUndefined()
    }).pipe(Effect.provide(stepContextLayer())),
  )
}, 30_000)

it('已知时间、业务时间与可见代次独立，查询为空也能感知新增，旧引用不能绕过撤销', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const { documentId, collectionId } = yield* as(createDocument({ collectionName: '有效期' }))
      const [space] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const request = {
        version: 2,
        task: 'lookup',
        query: '车船票报销',
        collectionIds: [collectionId],
      } as const
      const ask = (overrides: Partial<ContextAssessmentInput> = {}) =>
        as(ContextEngine.assess({ ...request, collectionIds: [collectionId], ...overrides }))
      const first = yield* ask()
      expect(first).toMatchObject({ status: 'unknown', evidence: [], blocked: true })
      const publish = Effect.fnUntraced(function* (body: string, validFrom: string) {
        const receipt = yield* as(
          submitRevision({
            documentId,
            title: '差旅规范',
            body,
            validFrom,
            requestKey: randomUUID(),
          }),
        )
        expect(yield* executeContextBuild({ ...space!, buildId: receipt.buildId })).toEqual({
          status: 'published',
        })
        return receipt
      })
      const before = '2018-01-01T00:00:00Z'
      const then = '2021-01-01T00:00:00Z'
      const v1 = yield* publish('车船票报销需要双人验票。', before)
      const v1view = yield* ask({ previousGeneration: first.generation })
      expect(v1view).toMatchObject({ status: 'stale', blocked: true, gaps: ['sourceChanged'] })
      expect(v1view.generation).not.toBe(first.generation)
      const read = yield* ask()
      expect(read).toMatchObject({
        status: 'evidence',
        evidence: [{ item: { revision: v1.revisionId } }],
      })
      expect(read.generation).toBe(v1view.generation)
      const badTokens = yield* ask().pipe(
        Effect.provideService(ContextAssembly, {
          countTokens: () => {
            throw new Error('计量失败')
          },
        }),
      )
      expect(badTokens).toMatchObject({
        status: 'evidence',
        meter: { fallback: true, tokenizer: 'upperBound' },
      })
      let elapsed = 0
      const timer = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
      const late = yield* ask({ budget: { deadlineMs: 50 } }).pipe(
        Effect.provideService(ContextAssembly, {
          countTokens: () => {
            elapsed += 100
            return 20
          },
        }),
        Effect.ensuring(Effect.sync(() => timer.mockRestore())),
      )
      expect(late).toMatchObject({ blocked: true, gaps: expect.arrayContaining(['time']) })
      expect(late.status).not.toBe('evidence')
      const ref = read.evidence[0]!.item.ref
      expect(yield* as(ContextEngine.readEvidence({ ref }))).toEqual(read.evidence[0]!.item)
      const tiny = yield* ask({ budget: { maxTokens: 4, historyTokens: 4 } })
      expect(tiny).toMatchObject({
        status: 'unknown',
        evidence: [],
        gaps: ['budget'],
        blocked: true,
      })
      const v2 = yield* publish('车船票报销需要审核电子凭证。', '2022-01-01T00:00:00Z')
      expect((yield* ask()).evidence[0]!.item.revision).toBe(v2.revisionId)
      expect((yield* Effect.flip(as(ContextEngine.readEvidence({ ref })))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      const historical = yield* ask({ asOf: { validAt: then, knownAt: read.knownAt } })
      expect(historical).toMatchObject({
        status: 'evidence',
        evidence: [{ item: { revision: v1.revisionId } }],
      })
      const original = historical.evidence[0]!.item
      expect(yield* as(ContextEngine.readEvidence({ ref: original.ref }))).toEqual(original)
      expect((yield* ask({ asOf: { validAt: then } })).evidence).toEqual([])
      expect(
        (yield* ask({ asOf: { validAt: '2017-01-01T00:00:00Z', knownAt: read.knownAt } })).evidence,
      ).toEqual([])
      expect(
        (yield* Effect.flip(ask({ asOf: { validAt: then, knownAt: '2099-01-01T00:00:00Z' } })))
          .code,
      ).toBe('UNPROCESSABLE_ENTITY')
      yield* as(revokeRevision({ documentId, revisionId: v1.revisionId }))
      expect((yield* Effect.flip(as(ContextEngine.readEvidence({ ref: original.ref })))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      expect((yield* ask({ asOf: { validAt: then, knownAt: read.knownAt } })).evidence).toEqual([])
    }),
  )
}, 30000)

it('汇总清单使用已发布的整行表格，核算留存筛选条件和分母，缺行或单位不符时停止', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const { documentId, collectionId } = yield* as(createDocument({ collectionName: '月度报告' }))
      const [space] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const add = Effect.fnUntraced(function* (documentId: string, rows: string) {
        const receipt = yield* as(
          upload({
            documentId,
            title: '水电汇总',
            format: 'csv',
            requestKey: randomUUID(),
            base64: Buffer.from('区域,备注,费用（元）\r\n' + rows).toString('base64'),
          }).pipe(historicalCsv(3, rows.includes('另附明细') ? [1, 2, 1] : [1, 1])),
        )
        expect(yield* executeContextBuild({ ...space!, buildId: receipt.buildId })).toEqual({
          status: 'published',
        })
      })
      yield* add(documentId, '北区,"水费,\n另附明细",13.54\r\n南区,电费,51.77\r\n')
      yield* add((yield* as(createDocument({ collectionId }))).documentId, '北区,公摊,3.11\r\n')
      const measure = {
        operation: 'average',
        column: '费用',
        unit: '元',
        scale: 2,
        filter: { column: '区域', equals: '北区' },
      } as const
      const ask = (extra: Partial<ContextAssessmentInput> = {}) =>
        as(
          ContextEngine.assess({
            version: 2,
            query: '北区平均费用',
            task: 'statistics',
            collectionIds: [collectionId],
            measure,
            ...extra,
          }),
        )
      const result = yield* ask()
      expect(result).toMatchObject({
        status: 'evidence',
        blocked: false,
        inventory: { visible: 2, processed: 2, complete: true },
        calculation: {
          value: '8.32',
          unit: '元',
          denominator: 2,
          filter: measure.filter,
          rounding: 'half-even',
        },
      })
      expect(result.calculation?.inputs.map((x) => x.value).sort()).toEqual(['13.54', '3.11'])
      expect(result.calculation?.inputs.every((x) => x.row === 2)).toBe(true)
      expect(
        ContextAssessmentSchema.safeParse({
          ...result,
          calculation: {
            ...result.calculation,
            value: '987654',
            denominator: 123,
            inputs: [],
          },
        }).success,
      ).toBe(false)
      expect(
        ContextAssessmentSchema.safeParse({
          ...result,
          evidence: [],
          decisions: [],
          extracts: [],
          calculation: undefined,
        }).success,
      ).toBe(false)
      // 首次快照与最终复核之间短暂撤回一份资料，不能将扫描时的子集标成完整。
      const runtime = yield* ContextDatabase
      assert(runtime)
      const authz = yield* AuthzService
      let reads = 0
      const concurrent: DbServiceShape['withTransaction'] = (run, options) =>
        Effect.gen(function* () {
          const index = ++reads
          if (index === 2) {
            yield* as(setDocumentEnabled({ documentId, enabled: false })).pipe(
              Effect.provideService(ContextDatabase, runtime),
              Effect.provideService(AuthzService, authz),
            )
          }
          const answer = yield* db.withTransaction(run, options)
          if (index === 2) {
            yield* as(setDocumentEnabled({ documentId, enabled: true })).pipe(
              Effect.provideService(ContextDatabase, runtime),
              Effect.provideService(AuthzService, authz),
            )
          }
          return answer
        })
      const raced = yield* ask().pipe(
        Effect.provideService(ContextDatabase, {
          ...runtime,
          db: { ...db, withTransaction: concurrent },
        }),
      )
      expect(reads).toBeGreaterThanOrEqual(3)
      expect(raced).toMatchObject({ status: 'stale', blocked: true, evidence: [], extracts: [] })
      expect(raced.calculation).toBeUndefined()
      expect((yield* ask({ previousGeneration: result.generation })).status).toBe('stale')
      const limited = yield* ask({ budget: { candidates: 1 } })
      expect(limited.inventory).toEqual({ visible: 2, processed: 1, complete: false })
      expect(limited.calculation).toBeUndefined()
      expect(limited.next).toBe('continueBatch')
      assert(limited.continuation)
      const resume = {
        budget: { candidates: 1 },
        cursor: limited.continuation,
        previousGeneration: limited.generation,
      }
      const done = yield* ask(resume)
      expect(done).toMatchObject({
        inventory: { processed: 2, visible: 2, complete: true },
        status: 'evidence',
        calculation: { value: '8.32', denominator: 2 },
        meter: { candidates: 1 },
      })
      expect(done.continuation).toBeUndefined()
      expect((yield* ask(resume)).calculation).toEqual(done.calculation)
      expect((yield* Effect.flip(ask({ ...resume, query: '另一个任务' }))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      yield* as(setDocumentEnabled({ documentId, enabled: false }))
      const invalid = yield* ask(resume)
      expect(invalid).toMatchObject({ status: 'stale', evidence: [], extracts: [], blocked: true })
      expect(invalid.calculation).toBeUndefined()
      expect(invalid.continuation).toBeUndefined()
      yield* as(setDocumentEnabled({ documentId, enabled: true }))
      expect((yield* ask({ measure: { ...measure, unit: '万元' } })).gaps).toContain('incompatible')
      expect(
        (yield* ask({ measure: { ...measure, filter: undefined, operation: 'sum' } })).calculation
          ?.value,
      ).toBe('68.42')
      expect(
        (yield* ask({
          measure: {
            ...measure,
            filter: undefined,
            operation: 'count',
            column: '备注',
            unit: '条',
            scale: 0,
          },
        })).calculation?.value,
      ).toBe('3')
      expect(
        (yield* ask({ task: 'enumerate', measure: undefined, budget: { maxBytes: 128 } })).inventory
          ?.complete,
      ).toBe(false)
      const selection = { column: '区域', duplicates: 'distinct' } as const
      const listing = {
        task: 'enumerate',
        measure: undefined,
        query: '有哪些区域',
        selection,
      } as const
      const first = yield* ask({ ...listing, budget: { candidates: 1 } })
      expect(first).toMatchObject({
        blocked: true,
        inventory: { complete: false },
        next: 'continueBatch',
      })
      expect(first.enumeration).toBeUndefined()
      assert(first.continuation)
      const page = {
        ...listing,
        cursor: first.continuation,
        budget: { candidates: 1 },
        previousGeneration: first.generation,
      }
      const list = yield* ask(page)
      expect(list).toMatchObject({
        status: 'evidence',
        blocked: false,
        inventory: { complete: true, visible: 2 },
        enumeration: { ...selection, denominator: 3, matched: 3 },
        decisions: [{ needId: 'enumeration', state: 'supported' }],
      })
      assert(list.enumeration)
      const north = list.enumeration.items.find(({ value }) => value === '北区')
      expect(north?.locations.map(({ row, column }) => [row, column])).toEqual([
        [2, 1],
        [2, 1],
      ])
      expect(new Set(north?.locations.map(({ evidenceId }) => evidenceId)).size).toBe(2)
      expect(list.enumeration.items.find(({ value }) => value === '南区')?.locations).toMatchObject(
        [{ row: 3, column: 1 }],
      )
      expect(
        ContextAssessmentSchema.safeParse({
          ...list,
          enumeration: { ...list.enumeration, matched: 2 },
        }).success,
      ).toBe(false)
      expect(
        ContextAssessmentSchema.safeParse({
          ...list,
          inventory: { ...list.inventory, complete: false },
        }).success,
      ).toBe(false)
      expect(ContextAssessmentSchema.safeParse({ ...list, enumeration: undefined }).success).toBe(
        false,
      )
      const filtered = {
        ...selection,
        column: '备注',
        filter: measure.filter,
        duplicates: 'rows',
      } as const
      expect((yield* Effect.flip(ask({ ...page, selection: filtered }))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      const filteredList = yield* ask({ ...listing, selection: filtered })
      expect(filteredList.enumeration?.items.map(({ value }) => value).sort()).toEqual([
        '公摊',
        '水费,\n另附明细',
      ])
      expect(filteredList.generation).not.toBe(list.generation)
      const noMatches = yield* ask({
        ...listing,
        selection: { ...filtered, filter: { column: '区域', equals: '西区' } },
      })
      expect(noMatches).toMatchObject({
        status: 'evidence',
        enumeration: { denominator: 3, matched: 0, items: [] },
      })
      const wrong = yield* ask({ ...listing, selection: { ...selection, column: '审批人' } })
      expect(wrong).toMatchObject({ blocked: true, inventory: { complete: true } })
      expect(wrong.gaps).toContain('incompatible')
      expect(wrong.enumeration).toBeUndefined()
      const unrelated = yield* ask({
        task: 'enumerate',
        query: '列出所有报销审批人',
        measure: undefined,
      })
      expect(unrelated).toMatchObject({
        status: 'partial',
        blocked: true,
        inventory: { complete: true },
      })
      expect(unrelated.next).not.toBe('stop')
      yield* add((yield* as(createDocument({ collectionId }))).documentId, '北区,合计,100.00\r\n')
      expect((yield* ask()).gaps).toContain('incompatible')
    }),
  )
}, 30000)

it('最后一次外部快照等待期间撤销登录，禁止交付已查得的原文', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const { as, id } = yield* identity()
      const db = yield* DbService
      let snapshots = 0
      const backend: IndependentContext = {
        kind: 'source',
        id: 'timed',
        snapshot: async () => {
          if (++snapshots === 2) {
            await Effect.runPromise(db.executeRows(sql`DELETE FROM "session" WHERE user_id=${id}`))
          }
          return { generation: '1' }
        },
        search: async (_, __, ___, { binding }) => ({ binding, refs: ['case'] }),
        read: async (_, __, ___, { binding }) => ({
          binding,
          items: [
            {
              ref: 'case',
              revision: 'r1',
              source: 'record',
              title: '派工单',
              text: '异常工单保留附件。',
              locations: [{ kind: 'record', label: '附件' }],
              precision: 'exact',
              reviewRequired: false,
            },
          ],
        }),
      }
      const response = yield* as(
        ContextEngine.assess({ version: 2, task: 'lookup', query: '异常工单' }),
      ).pipe(Effect.provideService(ContextBackend, backend), Effect.result)
      expect(snapshots).toBe(2)
      expect(response).toMatchObject({ _tag: 'Failure', failure: { code: 'UNAUTHORIZED' } })
      expect(JSON.stringify(response)).not.toContain('保留附件')
    }),
  )
}, 30000)

it('外部 FTS5 自持索引和记录键，无引擎数据库也能查询。整引擎替换须回读，换版和跨主体不可交付', async ({
  onTestFinished,
}) => {
  const index = new DatabaseSync(':memory:')
  onTestFinished(() => index.close())
  index.exec(
    'CREATE VIRTUAL TABLE docs USING fts5(ref UNINDEXED,reader UNINDEXED,body,tokenize=trigram)',
  )
  await withPublishedHarness(
    Effect.gen(function* () {
      const { as, id } = yield* identity()
      const other = yield* identity()
      const q = { version: 2, task: 'lookup', query: '异常工单' } as const
      const insert = index.prepare('INSERT INTO docs(ref,reader,body) VALUES(?,?,?)')
      insert.run('issue/A', id, '异常工单保留附件。')
      insert.run('issue/B', other.id, '异常工单内部批注。')
      const search = index.prepare(
        'SELECT ref FROM docs WHERE reader=? AND docs MATCH ? ORDER BY ref',
      )
      const open = index.prepare('SELECT body FROM docs WHERE ref=? AND reader=?')
      const item: ContextEvidence = {
        ref: 'issue/A',
        revision: 'etag-A',
        source: 'record',
        title: '派工单',
        text: '异常工单保留附件。',
        precision: 'exact',
        reviewRequired: false,
        locations: [{ kind: 'record', label: '工单详情 / 处理记录' }],
      }
      let generation = 1
      let change = false
      const backend: IndependentContext = {
        kind: 'source',
        id: 'tickets',
        snapshot: async () => ({ generation: String(generation) }),
        search: async (reader, input, _, { binding }) => {
          expect(Object.keys(reader).sort()).toEqual(['departmentIds', 'roleIds', 'userId'])
          const refs = search
            .all(reader.userId, '"' + input.query.replaceAll('"', '""') + '"')
            .map((row) => String(row.ref))
          if (change) {
            generation++
          }
          return { refs, binding }
        },
        read: async (reader, refs, _, { binding, asOf }) => ({
          binding,
          items: refs.map((ref) => {
            const row = open.get(ref, reader.userId)
            if (!row) {
              throw new Error('无此记录')
            }
            if (item.validTo && asOf?.knownAt !== '2022-03-01T00:00:00Z') {
              throw new Error('缺少原获知时刻')
            }
            return { ...item, ref, text: String(row.body) }
          }),
        }),
      }
      const ask = (driver: IndependentContext) =>
        as(ContextEngine.assess(q)).pipe(
          Effect.provideService(ContextBackend, driver),
          Effect.provideService(ContextDatabase, undefined),
        )
      const packet = yield* ask(backend)
      const partial = yield* as(
        ContextEngine.assess({
          version: 2,
          task: 'multiHop',
          query: 'AB-1 是否可以报销？CD-2 能否退款？',
        }),
      ).pipe(
        Effect.provideService(ContextBackend, {
          ...backend,
          search: async (_, __, ___, { binding }) => ({ binding, refs: ['A', 'B'] }),
          read: async (_, refs, __, { binding }) => ({
            binding,
            items: refs.map((ref) => ({
              ...item,
              ref,
              text: ref === 'A' ? 'AB-1 的档案存放在东库。' : 'CD-2 昨日已签收。',
            })),
          }),
        }),
      )
      expect(partial.blocked).toBe(true)
      expect(partial.decisions.filter((d) => d.state === 'supported')).toHaveLength(0)
      expect(partial.next).not.toBe('stop')
      expect(packet.evidence).toEqual([
        { id: 'E1', item: { ...item, ref: expect.stringMatching(/^external\./u) } },
      ])
      expect(packet.status).toBe('evidence')
      expect(JSON.stringify(packet)).not.toContain('内部批注')
      expect
        .soft(
          ContextAssessmentSchema.safeParse({
            ...packet,
            decisions: packet.decisions.map((d) => ({ ...d, state: 'partial' })),
          }).success,
        )
        .toBe(false)
      // 同一父文中的编号、字段和否定方向均不能拼成新陈述。外部召回可能只返回弱相关的行。
      const statement = (query: string, text: string, title = '工单详情') =>
        as(ContextEngine.assess({ ...q, query })).pipe(
          Effect.provideService(ContextBackend, {
            ...backend,
            search: async (_, __, ___, { binding }) => ({ binding, refs: ['issue/A'] }),
            read: async (_, __, ___, { binding }) => ({
              binding,
              items: [{ ...item, title, text }],
            }),
          }),
        )
      for (const [query, text] of [
        ['ST-24 退款多久到账？', 'ST-24 仍待签收。ST-240 退款到账需三天。'],
        ['允许开具证明', '不允许开具证明。'],
        ['上限为5元', '上限为5元以上的说法不正确。'],
        ['登记日期是多少？', '登记日期是多少？请等待后续通知。'],
        ['ST-24 的票价是多少元？', 'ST-24 的票价尚未核实。ST-24 的优惠金额为 18 元。'],
        ['是否已发货？', '订单发货情况详见处理记录。'],
        ['南区的配送时限是多少？', '南区的配送时限未知。北区的配送时限为两天。'],
      ] as const) {
        const weak = yield* statement(query, text)
        expect
          .soft(weak, query)
          .toMatchObject({ status: 'partial', blocked: true, next: 'clarify' })
        expect
          .soft(
            weak.decisions.some((d) => d.state === 'supported'),
            query,
          )
          .toBe(false)
        expect.soft(weak.extracts[0]?.quote, query).toBe(text)
      }
      for (const [query, text] of [
        ['ST-24 的票价是多少元？', 'ST-24 的票价为 18 元。'],
        ['请查一下南区的配送时限是多少？', '南区的配送时限为两个工作日。'],
        ['请查询 ST-24。', 'ST-24 等待入库。'],
      ] as const) {
        expect.soft(yield* statement(query, text), query).toMatchObject({
          status: 'evidence',
          blocked: false,
          decisions: [{ state: 'supported' }],
        })
      }
      const oversized = {
        ...item,
        locations: Array.from({ length: 120 }, () => ({
          ...item.locations[0]!,
          headingPath: ['大'.repeat(12800)],
        })),
      }
      const excessive = yield* ask({
        ...backend,
        read: async (_, __, ___, { binding }) => ({ binding, items: [oversized] }),
      }).pipe(Effect.result)
      expect(excessive._tag).toBe('Failure')

      const ref = packet.evidence[0]!.item.ref
      const read = ContextEngine.readEvidence({ ref }).pipe(
        Effect.provideService(ContextBackend, backend),
        Effect.provideService(ContextDatabase, undefined),
      )
      expect(yield* as(read)).toEqual({ ...item, ref })
      expect((yield* Effect.flip(other.as(read))).code).toBe('UNPROCESSABLE_ENTITY')
      item.revision = 'etag-B'
      expect(yield* as(read).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { code: 'UNPROCESSABLE_ENTITY' },
      })
      item.revision = 'etag-A'
      const moved = as(ContextEngine.readEvidence({ ref })).pipe(
        Effect.provideService(ContextBackend, { ...backend, id: 'other-tenant' }),
      )
      expect((yield* Effect.flip(moved)).code).toBe('UNPROCESSABLE_ENTITY')
      change = true
      expect(yield* ask(backend)).toMatchObject({
        status: 'stale',
        blocked: true,
        evidence: [],
        extracts: [],
      })
      change = false
      item.validFrom = '2019-01-01T00:00:00Z'
      item.validTo = '2023-01-01T00:00:00Z'
      const historical = yield* as(
        ContextEngine.assess({
          ...q,
          asOf: {
            validAt: '2020-03-01T00:00:00Z',
            knownAt: '2022-03-01T00:00:00Z',
          },
        }),
      ).pipe(Effect.provideService(ContextBackend, backend))
      const old = historical.evidence[0]!.item
      expect(
        yield* as(ContextEngine.readEvidence({ ref: old.ref })).pipe(
          Effect.provideService(ContextBackend, backend),
        ),
      ).toEqual(old)
      delete item.validFrom
      delete item.validTo
      const engine: IndependentContext = {
        kind: 'engine',
        id: 'complete',
        rules: 'external-v1',
        snapshot: backend.snapshot,
        read: backend.read,
        assess: async (_reader, _input, _signal, { generation, binding, validAt, knownAt }) => ({
          binding,
          packet: {
            ...packet,
            evidence: [{ id: 'E1', item }],
            rules: 'external-v1',
            generation,
            validAt,
            knownAt,
          },
        }),
      }
      const valid = yield* ask(engine)
      expect(valid).toMatchObject({
        status: 'evidence',
        rules: 'external-v1',
        evidence: [{ id: 'E1', item: { ...item, ref: expect.any(String) } }],
      })
      expect(valid.evidence[0]!.item.ref).not.toBe(ref)
      const captured: typeof engine.assess = async (...args) => {
        const result = await engine.assess(...args)
        return { ...result, packet: { ...result.packet, generation: 'previous' } }
      }
      expect((yield* Effect.flip(ask({ ...engine, assess: captured }))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      expect(
        (yield* Effect.flip(
          ask({
            ...engine,
            assess: async (...args) => ({
              ...(await engine.assess(...args)),
              binding: 'wrong-task',
            }),
          }),
        )).code,
      ).toBe('UNPROCESSABLE_ENTITY')
      index.prepare('UPDATE docs SET body=? WHERE ref=?').run('异常工单按新规定处置。', 'issue/A')
      expect(yield* ask(engine)).toMatchObject({ status: 'stale', evidence: [], extracts: [] })
      const db = yield* DbService
      yield* db.executeRows(sql`DELETE FROM "session" WHERE user_id=${id}`)
      expect((yield* Effect.flip(ask(engine))).code).toBe('UNAUTHORIZED')
    }),
  )
}, 30000)

it('双级同意、预算、核验失败一次修复与最终交付复读，步骤只取得当轮引用', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const { documentId, collectionId } = yield* as(createDocument({ collectionName: '公开制度' }))
      const [space] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const text = '车船票报销需要双人验票，临时通行证除外。'
      const base = { documentId, title: '票据', body: text, requestKey: randomUUID() }
      const first = yield* as(submitRevision(base))
      yield* executeContextBuild({ ...space!, buildId: first.buildId })
      const q = {
        version: 2,
        task: 'lookup',
        query: '车船票报销',
        generate: true,
        budget: { maxCostCny: '4' },
      } as const
      const usage = {
        purpose: 'generate' as const,
        model: extractionTarget.model,
        costCny: '0.00028',
        input: 100,
        output: 10,
        cached: 0,
        elapsedMs: 2,
      }
      let faulty = true
      const generate = vi.fn<NonNullable<ModelProvider['generate']>>(async (prompt: string) => {
        expect(prompt).not.toContain(documentId)
        expect(prompt).not.toContain(first.revisionId)
        const quote = faulty ? '车船票报销需要双人验票' : text
        faulty = false
        return { value: JSON.stringify({ extracts: [{ evidenceId: 'E1', quote }] }), usage }
      })
      const ask = (input: ContextAssessmentInput = q) =>
        as(ContextEngine.assess(input)).pipe(
          Effect.provideService(ContextModels, { generate, extraction: extractionTarget }),
        )
      const denied = yield* Effect.flip(ask({ ...q, collectionIds: [randomUUID()] }))
      expect(denied).toMatchObject({
        code: 'DATA_SCOPE_DENIED',
        params: { modelDispatched: false },
      })
      expect((yield* ask()).gaps).toContain('externalDisabled')
      yield* db.executeRows(
        sql`UPDATE context_collections SET classification='public',egress_policy_id='deepseek-extract-text-v1'`,
      )
      expect((yield* ask()).gaps).toContain('externalDisabled')
      yield* db.executeRows(
        sql`UPDATE context_documents SET classification='public',egress_policy_id='deepseek-extract-text-v1'`,
      )
      expect((yield* ask({ ...q, budget: { maxCostCny: '0.01' } })).gaps).toContain('budget')
      const otherProvider = vi.fn<NonNullable<ModelProvider['generate']>>(async () => ({
        value: '{}',
        usage: { ...usage, model: 'other', costCny: '7' },
      }))
      const refused = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, { generate: otherProvider }),
      )
      expect(otherProvider).not.toHaveBeenCalled()
      expect(refused.gaps).toContain('externalDisabled')
      expect(generate).not.toHaveBeenCalled()
      const broken = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: otherProvider,
        }),
      )
      expect(broken.meter).toMatchObject({
        calls: [],
        costCny: '0',
        outstandingCny: '2.105344',
        fallback: true,
      })
      expect(broken.gaps).toContain('invalidAnswer')
      const truncated = { ...usage, input: 120, output: 1024, costCny: '0.008432' }
      const truncatedResponse = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: async () => {
            throw new ModelCallError('0', truncated)
          },
        }),
      )
      expect(truncatedResponse.meter).toMatchObject({
        calls: [truncated],
        costCny: '0.008432',
        fallback: true,
      })
      expect(truncatedResponse.gaps).toContain('invalidAnswer')
      const problem = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: async () => {
            throw new Error('网络结果未知')
          },
        }),
      )
      expect(problem.meter.outstandingCny).toBe('2.105344')
      const overrun = yield* as(
        ContextEngine.assess({ ...q, budget: { maxCostCny: '4', maxTokens: 2600 } }),
      ).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: async () => ({
            value: '{}',
            usage: { ...usage, costCny: '0.00608', input: 3000 },
          }),
        }),
      )
      expect(overrun.gaps).toContain('budget')
      expect(overrun.meter.costCny).toBe('0.00608')
      expect(overrun.meter.calls).toHaveLength(1)
      const result = yield* ask()
      expect(result.extracts).toEqual([{ evidenceId: 'E1', quote: text }])
      expect(generate).toHaveBeenCalledTimes(2)
      expect(result.meter.costCny).toBe('0.00056')
      expect(generate.mock.calls[0]?.[0]).not.toBe(generate.mock.calls[1]?.[0])
      expect(result.meter.bytes).toBe(Buffer.byteLength(modelInput(q, result.evidence)))
      expect(result.meter.reservedTokens).toBe(1024)
      const obtained = yield* as(
        Effect.gen(function* () {
          const provider = yield* StepContextProvider
          return yield* provider!.check({ query: q.query, budgetMs: 3000 })
        }),
      ).pipe(Effect.provide(stepContextLayer()))
      expect(obtained).toMatchObject({ state: 'evidence', ref: result.evidence[0]!.item.ref })
      expect(JSON.stringify(obtained)).not.toContain('双人验票')
      const review = (
        readings: readonly string[],
        query = '补查票据登记条件',
        previousGeneration?: string,
      ) =>
        as(
          Effect.gen(function* () {
            const provider = yield* StepContextProvider
            return yield* provider!.check({ query, readings, budgetMs: 4000, previousGeneration })
          }),
        ).pipe(Effect.provide(stepContextLayer()))
      const verified = yield* review(['车船票报销', '双人验票', '通行证'])
      expect(verified).toMatchObject({ state: 'evidence', refs: [result.evidence[0]!.item.ref] })
      expect((yield* review(['车船票报销', '单人登记'])).state).not.toBe('evidence')
      expect(
        (yield* review(['车船票报销', '双人验票', '通行证'], '另一个目标', verified.generation))
          .state,
      ).toBe('stale')
      const incomplete = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: async () => ({
            value: '{"extracts":[{"evidenceId":"E1","quote":"断言"}]}',
            usage,
          }),
        }),
      )
      expect(incomplete.gaps).toContain('invalidAnswer')
      expect(incomplete.extracts).toEqual([{ evidenceId: 'E1', quote: text }])
      const revoke = yield* Effect.context<DbService | AuthzService>()
      const deniedAfter = yield* Effect.flip(
        as(ContextEngine.assess({ ...q, collectionIds: [collectionId] })).pipe(
          Effect.provideService(ContextModels, {
            extraction: extractionTarget,
            generate: async () => {
              await Effect.runPromise(
                db.executeRows(
                  sql`UPDATE context_collections SET audience='roles' WHERE id=${collectionId}`,
                ),
              )
              return {
                value: JSON.stringify({ extracts: [{ evidenceId: 'E1', quote: text }] }),
                usage,
              }
            },
          }),
        ),
      )
      expect(deniedAfter).toMatchObject({
        code: 'DATA_SCOPE_DENIED',
        params: { modelDispatched: true },
      })
      expect(JSON.stringify(deniedAfter)).not.toContain(text)
      yield* db.executeRows(
        sql`UPDATE context_collections SET audience='all' WHERE id=${collectionId}`,
      )
      const stale = yield* as(ContextEngine.assess(q)).pipe(
        Effect.provideService(ContextModels, {
          extraction: extractionTarget,
          generate: async () => {
            await Effect.runPromise(
              as(revokeRevision({ documentId, revisionId: first.revisionId })).pipe(
                Effect.provide(revoke),
              ),
            )
            return {
              value: JSON.stringify({ extracts: [{ evidenceId: 'E1', quote: text }] }),
              usage,
            }
          },
        }),
      )
      expect(stale).toMatchObject({
        status: 'stale',
        evidence: [],
        extracts: [],
        blocked: true,
        meter: { costCny: '0.00028' },
      })
      expect(JSON.stringify(stale)).not.toContain(text)
    }),
  )
}, 30000)

it('检查构建逐页只读实际子块，完整父证据单独读，换版或停用后游标和原引用失效', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const { documentId } = yield* as(createDocument({ collectionName: '检索块检查' }))
      const [space] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const source = Array.from(
        { length: 160 },
        (_, i) => '志愿排班须核对场地与人数。第 ' + i + ' 项按时登记。',
      ).join('\n')
      const bytes = Buffer.from(source)
      const publish = Effect.fnUntraced(function* () {
        const { buildId } = yield* as(
          upload({
            documentId,
            title: '排班',
            format: 'txt',
            requestKey: randomUUID(),
            base64: bytes.toString('base64'),
          }),
        )
        expect(yield* executeContextBuild({ buildId, ...space! })).toEqual({ status: 'published' })
        return buildId
      })
      const buildId = yield* publish()
      const part = (after?: number) =>
        as(inspectBuild({ documentId, buildId, includeChunks: true, limit: 1, after }))
      const first = yield* part()
      expect(first.chunks).toHaveLength(1)
      expect(first.next).toBe(0)
      const second = yield* part(first.next)
      expect(second.chunks).toHaveLength(1)
      expect(second.next).toBe(1)
      const chunks = [first.chunks[0]!, second.chunks[0]!]
      const parents: string[] = []
      for (const { entry: child } of chunks) {
        const { ref, anchor } = child.citations[0]!
        expect(child.text).toBe(
          bytes.subarray(anchor.startOffset, anchor.endOffset).toString('utf8'),
        )
        const parent = yield* as(ContextEngine.open({ ref }))
        expect(parent.text).toContain(child.text)
        expect(parent.id).toBe(child.id)
        expect(parent.text.length).toBeGreaterThan(child.text.length)
        parents.push(parent.id)
      }
      expect(parents[0]).toBe(parents[1])
      expect(chunks[0]!.entry.text).not.toBe(chunks[1]!.entry.text)
      const ref = chunks[0]!.entry.citations[0]!.ref
      yield* as(setDocumentEnabled({ documentId, enabled: false }))
      expect((yield* Effect.flip(part(first.next))).code).toBe('UNPROCESSABLE_ENTITY')
      expect((yield* Effect.flip(as(ContextEngine.open({ ref })))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      yield* as(setDocumentEnabled({ documentId, enabled: true }))
      yield* publish()
      expect((yield* Effect.flip(part(first.next))).code).toBe('UNPROCESSABLE_ENTITY')
      expect((yield* Effect.flip(as(ContextEngine.open({ ref })))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
    }),
  )
}, 30000)
it('旧解析或切分的已发布材料在列表、任务、历史、引用回读时持续标记复核', async () => {
  await withPublishedHarness((pg) =>
    Effect.gen(function* () {
      const db = yield* DbService
      const rt = yield* ContextDatabase
      const { as } = yield* identity()
      const text = '存货须复点。'
      let legacy = 'v1'
      const parser: ContextParser = {
        formats: ['docx', 'pdf'],
        parse: async (format) => ({
          body: text,
          sourceMap: {
            format,
            version: 1 as const,
            reviewRequired: false,
            parserVersion: 'local-' + format + '-' + legacy,
            regions: [
              format === 'docx'
                ? { kind: 'paragraph' as const, firstLine: 1, lastLine: 1, paragraph: 1 }
                : {
                    kind: 'page' as const,
                    firstLine: 1,
                    lastLine: 1,
                    page: 1,
                    method: 'native' as const,
                    box: [0, 0, 1, 1] as [number, number, number, number],
                  },
            ],
          },
        }),
      }
      for (const [format, version] of [
        ['txt', 'v1'],
        ['txt', 'v2'],
        ['docx', 'v1'],
        ['pdf', 'v1'],
        ['docx', 'v2'],
        ['pdf', 'v2'],
      ] as const) {
        legacy = version
        const { documentId, collectionId } = yield* as(
          createDocument({ collectionName: '存货-' + format + version }),
        )
        const receipt = yield* as(
          upload({
            format,
            documentId,
            requestKey: randomUUID(),
            title: '存货',
            base64: Buffer.from(text).toString('base64'),
          }),
        ).pipe(Effect.provideService(ContextDatabase, { ...rt!, parser }))
        const [w] = yield* db.executeRows<{ workspaceId: string }>(
          sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
        )
        expect(yield* executeContextBuild({ ...w!, buildId: receipt.buildId })).toEqual({
          status: 'published',
        })
        // 仅以隔离库夹具模拟已存在的旧切分版本。业务访问仍用真实受限账号。
        if (format === 'txt') {
          yield* Effect.promise(() =>
            pg.query('UPDATE context_builds SET splitter_version=$2 WHERE id=$1', [
              receipt.buildId,
              'structure-' + version,
            ]),
          )
        }
        const request = {
          query: '存货须复点',
          collectionIds: [collectionId],
          version: 2 as const,
          task: 'lookup' as const,
        }
        const current = yield* as(ContextEngine.assess(request))
        const historical = yield* as(
          ContextEngine.assess({
            ...request,
            asOf: { validAt: current.validAt, knownAt: current.knownAt },
          }),
        )
        for (const packet of [current, historical]) {
          expect(packet).toMatchObject({
            blocked: true,
            status: 'partial',
            extracts: [],
            gaps: expect.arrayContaining(['review']),
          })
          const item = packet.evidence[0]!.item
          expect(item.reviewRequired).toBe(true)
          expect(yield* as(ContextEngine.readEvidence({ ref: item.ref }))).toEqual(item)
        }
        const inspected = yield* as(
          inspectBuild({ documentId, buildId: receipt.buildId, includeChunks: true }),
        )
        expect(inspected.chunks[0]!.entry.citations[0]?.source?.reviewRequired).toBe(true)
        const quick = yield* as(ContextEngine.resolve({ ...request, version: 1 }))
        expect(quick.entries[0]?.citations[0]?.source?.reviewRequired).toBe(true)
      }
    }),
  )
}, 30000)
it('跨库补足原单关联的规程和日志，不能用近似编号串单或把线索裁定成事实', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const create = Effect.fnUntraced(function* (title: string, body: string) {
        const doc = yield* as(createDocument({ collectionName: title }))
        const [w] = yield* db.executeRows<{ workspaceId: string }>(
          sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
        )
        const saved = yield* as(
          submitRevision({ documentId: doc.documentId, title, body, requestKey: randomUUID() }),
        )
        yield* executeContextBuild({ ...w!, buildId: saved.buildId })
        return { ...doc, ...saved }
      })
      const main = yield* create(
        '工位交接',
        'ST-24 断电复位，切换备用电源，异常号 ALM-82。\nST-240 出现风扇告警 BUG-90。',
      )
      const secondary = yield* create(
        '断电保护规程',
        '备用电源切换后须核对相序，异常必须保留交接回执。',
      )
      const event = yield* create('故障手册', 'ALM-82 表示相序检测超时，检查电缆。')
      const forbidden = yield* create('备用电源断电说明', '备用电源维护由专人现场检验。')
      yield* db.executeRows(
        sql`UPDATE context_documents SET audience='roles' WHERE id=${forbidden.documentId}`,
      )
      yield* create('交接补充', 'ST-240 已确认断电，备用电源备件已到。')
      yield* create('无关记录', 'BUG-90 仅需清灰。')
      const ask = (patch: Partial<ContextAssessmentInput> = {}) =>
        as(
          ContextEngine.assess({
            version: 2,
            task: 'diagnose',
            query: 'ST-24 为什么断电？',
            ...patch,
          }),
        )
      const packet = ContextAssessmentSchema.parse(yield* ask())
      const delivered = packet.evidence.map(({ item }) => item.revision)
      expect(delivered.toSorted()).toEqual(
        [main.revisionId, secondary.revisionId, event.revisionId].toSorted(),
      )
      expect(
        packet.evidence
          .filter((e) => e.background)
          .map((e) => e.item.revision)
          .toSorted(),
      ).toEqual([secondary.revisionId, event.revisionId].toSorted())
      expect(packet.trace.map((t) => t.reason)).toEqual(['query', 'related'])
      expect(packet.blocked).toBe(true)
      expect(packet.decisions.find((d) => d.needId === 'cause')?.state).toBe('unknown')
      const single = yield* ask({ budget: { rounds: 1 } })
      expect(single.evidence.map((e) => e.item.revision)).toEqual([main.revisionId])
      expect(single.gaps).toContain('budget')
      expect((yield* ask({ collectionIds: [main.collectionId] })).evidence).toHaveLength(1)
      expect((yield* ask({ query: 'ST-2 为什么断电？' })).evidence).toEqual([])
      const old = yield* ask({ asOf: { knownAt: packet.knownAt, validAt: packet.validAt } })
      expect(old.evidence.map((e) => e.item.revision).toSorted()).toEqual(delivered.toSorted())
      yield* as(
        revokeRevision({ documentId: secondary.documentId, revisionId: secondary.revisionId }),
      )
      expect(yield* ask({ previousGeneration: packet.generation })).toMatchObject({
        status: 'stale',
        evidence: [],
      })
    }),
  )
}, 30000)

it('业务规则只能从本轮原始记录取得同一主体和范围的证明，核对反例、等价证明、换版和失效边界', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const { as } = yield* identity()
      const at = '2026-05-20T11:00:00Z'
      let records = ['P-35|甲区|验收|是', 'P-35|乙区|签收|是', 'P-350|甲区|签收|是']
      const backend: IndependentContext = {
        kind: 'source',
        id: 'dispatch',
        snapshot: async () => ({ generation: hash('sha256', records.join('\n')) }),
        search: async (_, __, ___, { binding }) => ({
          binding,
          refs: records.map((_, i) => String(i)),
        }),
        read: async (_, refs, __, { binding }) => ({
          binding,
          items: refs.map((ref) => ({
            ref,
            revision: 'r1',
            title: '交接记录',
            text: records[Number(ref)]!,
            source: 'record',
            locations: [{ kind: 'record', label: '原始记录' }],
            precision: 'exact',
            reviewRequired: false,
          })),
        }),
      }
      const policy: NonNullable<typeof ContextAssembly.Service> = {
        statements: {
          version: 'dispatch-1',
          plan: ({ query }) => {
            const object = /^查询 ([A-Z]-\d+) 的交接结果$/u.exec(query)?.[1]
            if (!object) {
              return undefined
            }
            return {
              subject: object,
              scope: '甲区',
              goalVersion: 2,
              needs: [
                {
                  id: '完成交接',
                  proofs: [['验收', '签收'], ['免签回执']],
                  accepts: ['observation'],
                  onGap: 'stop',
                },
              ],
              read: ({ text }) => {
                const [subject, scope, condition, value, time] = text.split('|')
                if (!subject || !scope || !condition || (value !== '是' && value !== '否')) {
                  return []
                }
                return [
                  {
                    subject,
                    scope,
                    condition,
                    observedAt: time ?? at,
                    quote: text,
                    verdict: value === '是' ? 'supports' : 'refutes',
                  },
                ]
              },
            }
          },
        },
      }
      const request: ContextAssessmentInput = {
        version: 2,
        task: 'multiHop',
        query: '查询 P-35 的交接结果',
        asOf: { validAt: at, knownAt: at },
      }
      const ask = (extra: Partial<ContextAssessmentInput> = {}, adapter = policy) =>
        as(ContextEngine.assess({ ...request, ...extra })).pipe(
          Effect.provideService(ContextBackend, backend),
          Effect.provideService(ContextAssembly, adapter),
        )
      const partial = yield* ask()
      expect(partial).toMatchObject({
        status: 'partial',
        blocked: true,
        decisions: [
          { needId: '完成交接', state: 'partial', evidenceIds: ['E1'], missing: ['签收'] },
        ],
      })
      records.push('P-35|甲区|签收|是|2026-05-20T11:01:00Z')
      expect((yield* ask()).blocked).toBe(true)
      const late = yield* ask({ asOf: { validAt: at, knownAt: '2026-05-20T11:01:00Z' } })
      expect(late).toMatchObject({
        status: 'evidence',
        blocked: false,
        decisions: [{ state: 'supported' }],
      })
      records.push('P-35|甲区|免签回执|是')
      const waived = yield* ask()
      expect(waived).toMatchObject({
        status: 'evidence',
        blocked: false,
        decisions: [{ state: 'supported' }],
      })
      expect(waived.decisions[0]?.evidenceIds).toHaveLength(2)
      expect(
        (yield* ask(
          { previousGeneration: waived.generation },
          { statements: { ...policy.statements!, version: 'dispatch-2' } },
        )).status,
      ).toBe('stale')
      expect((yield* ask({ aspects: ['未记录的保险号码'] })).blocked).toBe(true)
      expect((yield* ask({ budget: { maxBytes: 144 } })).blocked).toBe(true)
      const failure = yield* ask(
        {},
        {
          statements: {
            version: 'exception',
            plan: () => {
              throw new Error('规则不可用')
            },
          },
        },
      )
      expect(failure.blocked).toBe(true)
      expect(failure.gaps).toContain('unavailable')
      records.push('P-35|甲区|免签回执|否')
      expect(yield* ask()).toMatchObject({
        status: 'conflict',
        blocked: true,
        decisions: [{ state: 'conflict' }],
      })
      const tight = yield* ask({ budget: { maxBytes: 340 } })
      expect(tight).toMatchObject({ status: 'conflict', blocked: true })
      expect(tight.gaps).toContain('budget')
      expect(tight.extracts.some((e) => e.quote.includes('免签回执'))).toBe(false)
      records = ['P-35|甲区|免签回执|否', 'P-35|甲区|签收|否']
      expect(yield* ask()).toMatchObject({ blocked: true, decisions: [{ state: 'refuted' }] })
    }),
  )
}, 30000)

it('直接提交的范围章节保留全部条件，超长首块返回可继续的有界定位', async () => {
  await withPublishedHarness(
    Effect.gen(function* () {
      const db = yield* DbService
      const { as } = yield* identity()
      const { documentId, collectionId } = yield* as(createDocument({ collectionName: '范围限定' }))
      const [w] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const body =
        '# 制度\n## 适用范围\n仅限研发部\n不含实习生\n## 标准\n差旅费 ID-A001 可以直接报销。'
      const saved = yield* as(
        submitRevision({ documentId, requestKey: randomUUID(), title: '制度', body }),
      )
      expect(yield* executeContextBuild({ ...w!, buildId: saved.buildId })).toEqual({
        status: 'published',
      })
      const packet = yield* as(
        ContextEngine.assess({
          task: 'lookup',
          version: 2,
          query: 'ID-A001',
          collectionIds: [collectionId],
        }),
      )
      const review = packet.evidence[0]!.item
      expect.soft(review.text).toContain('仅限研发部')
      expect.soft(review.text).toContain('不含实习生')
      expect(yield* as(ContextEngine.readEvidence({ ref: review.ref }))).toEqual(review)
      const long = 'A'.repeat(512 * 1024) + '\n尾部 ID-A001'
      const { buildId } = yield* as(
        upload({
          documentId,
          title: '长编码',
          format: 'txt',
          requestKey: randomUUID(),
          base64: Buffer.from(long).toString('base64'),
        }),
      )
      expect(yield* executeContextBuild({ ...w!, buildId })).toEqual({ status: 'published' })
      const inspect = (after?: number) =>
        as(inspectBuild({ documentId, buildId, includeChunks: true, after, limit: 1 }))
      const first = yield* inspect()
      expect(ContextInspectOutputSchema.parse(first)).toMatchObject({
        chunks: [],
        oversized: {
          ordinal: 0,
          startOffset: 0,
          endOffset: Buffer.byteLength(long.slice(0, long.indexOf('尾部'))),
        },
        next: 0,
      })
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(2048)
      const second = yield* inspect(first.next)
      expect(second.chunks[0]?.entry.text).toContain('尾部 ID-A001')
      expect(second.next).toBeUndefined()
      expect(
        ContextInspectOutputSchema.safeParse({ ...first, chunks: second.chunks }).success,
      ).toBe(false)
      expect(ContextInspectOutputSchema.safeParse({ ...first, next: 2 }).success).toBe(false)
      expect(
        ContextInspectOutputSchema.safeParse({
          ...first,
          oversized: { ordinal: 0, startOffset: 1, endOffset: 1 },
        }).success,
      ).toBe(false)
    }),
  )
}, 30000)

it('向量批次按双层外发、模型版本和摘要隔离，换版复用且不自动重发不明费用', async () => {
  await withPublishedHarness((pg) =>
    Effect.gen(function* () {
      const db = yield* DbService
      const live = (yield* ContextDatabase)!
      const { as } = yield* identity()
      const { documentId, collectionId } = yield* as(createDocument({ collectionName: '合成资料' }))
      const [w] = yield* db.executeRows<{ workspaceId: string }>(
        sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
      )
      const body = '入仓保留纸本记录。'
      const vector = Array.from({ length: 1024 }, (_, n) => (n === 0 ? 3 : 0))
      const embed = vi.fn<NonNullable<ModelProvider['embed']>>(async (texts) => ({
        value: texts.map(() => vector),
        usage: {
          purpose: 'embed',
          model: modelNames.embed,
          input: 10,
          output: 0,
          cached: 0,
          costCny: '0.0000028',
          elapsedMs: 5,
        },
      }))
      const withModels = <A, E, R>(
        run: Effect.Effect<A, E, R>,
        revision = 'a',
        provider: ModelProvider = { retrieval: retrievalTarget, embed },
      ) =>
        run.pipe(
          Effect.provideService(ContextDatabase, {
            ...live,
            retrieval: localRetrieval(
              JSON.stringify({
                vectors: { provider: 'siliconflow', revision, batchSize: 2 },
              }),
            ),
          }),
          Effect.provideService(ContextModels, provider),
        )
      const publish = Effect.fnUntraced(function* (text: string) {
        const saved = yield* as(
          submitRevision({ documentId, title: '仓储', body: text, requestKey: randomUUID() }),
        )
        const key = { ...w!, buildId: saved.buildId }
        expect((yield* withModels(executeContextBuild(key))).status).toBe('published')
        return key
      })
      const key = yield* publish(body)
      yield* db.executeRows(
        sql`UPDATE context_documents SET classification='public',egress_policy_id='siliconflow-retrieval-v1' WHERE id=${documentId}`,
      )
      expect((yield* withModels(refreshSearchIndex(key))).status).toBe('disabled')
      yield* db.executeRows(
        sql`UPDATE context_collections SET classification='public',egress_policy_id='qwen-deepseek-text-v1' WHERE id=${collectionId}`,
      )
      expect((yield* withModels(refreshSearchIndex(key), 'a', { embed })).status).toBe('disabled')
      expect(embed).not.toHaveBeenCalled()
      const current = yield* publish(body + '\n')
      expect(embed).toHaveBeenCalledOnce()
      expect((yield* withModels(executeContextBuild(current))).status).toBe('active')
      expect((yield* withModels(refreshSearchIndex(key))).status).toBe('inactive')
      expect((yield* withModels(refreshSearchIndex(current), 'b')).written).toBe(1)
      expect(embed).toHaveBeenCalledTimes(2)
      expect(
        yield* db.executeRows(sql`SELECT dimensions,embedding[1] AS first FROM context_embeddings`),
      ).toEqual([
        { dimensions: 1024, first: 1 },
        { dimensions: 1024, first: 1 },
      ])
      embed.mockRejectedValueOnce(new ModelCallError('0.00917504'))
      expect((yield* withModels(refreshSearchIndex(current), 'c')).status).toBe('uncertain')
      expect((yield* withModels(refreshSearchIndex(current), 'c')).written).toBe(0)
      expect(embed).toHaveBeenCalledTimes(3)
      embed.mockImplementationOnce(async (texts) => {
        await pg.query(
          "UPDATE context_documents SET egress_policy_id='local',policy_epoch=policy_epoch+1 WHERE id=$1",
          [documentId],
        )
        return {
          value: texts.map(() => vector),
          usage: {
            purpose: 'embed',
            model: modelNames.embed,
            input: 10,
            output: 0,
            cached: 0,
            costCny: '0.0000028',
            elapsedMs: 5,
          },
        }
      })
      expect((yield* withModels(refreshSearchIndex(current), 'd')).status).toBe('inactive')
      expect(
        yield* db.executeRows(sql`SELECT status FROM context_vector_batches ORDER BY status`),
      ).toEqual([
        { status: 'discarded' },
        { status: 'ready' },
        { status: 'ready' },
        { status: 'uncertain' },
      ])
      expect(
        (yield* db.executeRows(
          sql`SELECT batch_id FROM context_embeddings WHERE embedding IS NOT NULL`,
        )).length,
      ).toBe(2)
    }),
  )
}, 30000)
