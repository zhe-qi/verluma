import { hash, randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { RetryAfterError } from '@hatchet-dev/typescript-sdk/v1'
import { sql, type SQLWrapper } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { Cause, Effect, Exit } from 'effect'
import { Spy } from 'effect/testing'
import { afterAll, beforeAll, beforeEach } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { tupleKey } from '#shared/tuple-key'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'
import { ContextDatabase } from './ports.ts'
import { executeContextBuild, indexReceipt, planDocument, sections } from './provisioning.ts'
import { contextBuildTask, createTasks } from './tasks.ts'

const [task] = createTasks()
const roles = {
  app: 'app_user',
  source: 'ce_source',
  worker: 'ce_worker',
  publisher: 'ce_publisher',
}
const runtime = (db: DbServiceShape) =>
  Effect.provideService(ContextDatabase, { db, roles, wakeup: () => Effect.void })
const ctx = (attempt: number) => ({
  runId: randomUUID(),
  traceId: randomUUID(),
  taskName: task.name,
  attempt,
  signal: new AbortController().signal,
})
const body = ' 甲😀条款\r\n例外：保留空格  \n\n'
const title = '制度 "原文"'

// 只替换目标语句，其余事务、角色切换、触发器和回执仍在正式迁移上执行。
function omitStatement(db: DbServiceShape, text: string, omit: () => Effect.Effect<never[]>) {
  const dialect = new PgDialect()
  return runtime({
    ...db,
    executeRows: <T>(query: SQLWrapper) =>
      dialect.sqlToQuery(query.getSQL()).sql.includes(text) ? omit() : db.executeRows<T>(query),
  })
}

const fixture = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const actor = randomUUID()
  const workspaceId = randomUUID()
  const collection = randomUUID()
  const document = randomUUID()
  yield* db.executeRows(sql`INSERT INTO public."user"(id, username, name, is_super_admin)
    VALUES (${actor}, ${actor}, '测试构建者', true)`)
  yield* db.executeRows(sql`INSERT INTO context_workspaces(id, name, is_default)
    VALUES (${workspaceId}, '默认空间', true)`)
  yield* db.executeRows(sql`INSERT INTO context_collections(workspace_id, id, name, owner_id, classification, audience)
    VALUES (${workspaceId}, ${collection}, '制度', ${actor}, 'local', 'all')`)
  yield* db.executeRows(sql`INSERT INTO context_documents(workspace_id, id, collection_id, owner_id, classification, enabled)
    VALUES (${workspaceId}, ${document}, ${collection}, ${actor}, 'local', true)`)
  const revision = Effect.fnUntraced(function* (n: number, expired = false) {
    const revisionId = randomUUID()
    yield* db.executeRows(sql`INSERT INTO context_revisions(workspace_id, document_id, id, revision_no, title, body, valid_to)
      VALUES (${workspaceId}, ${document}, ${revisionId}, ${n}, ${title}, ${body},
        CASE WHEN ${expired} THEN clock_timestamp() END)`)
    return revisionId
  })
  const request = Effect.fnUntraced(function* (
    revisionId: string,
    parser = 'text-v1',
    splitter = 'document-v1',
    digest = hash('sha256', JSON.stringify([title, body])),
  ) {
    const buildId = randomUUID()
    yield* db.executeRows(sql`SELECT build_id FROM context_request_build(
      ${workspaceId}, ${document}, ${revisionId}, ${actor}, ${randomUUID()}, ${parser}, ${splitter},
      decode(${digest}, 'hex'), ${buildId})`)
    return { workspaceId, buildId }
  })
  const stages = (id: string) =>
    db.executeRows(sql`
    SELECT stage,status,attempt,failure_kind FROM context_build_stages WHERE build_id=${id} ORDER BY stage DESC`)
  return { db, actor, revision, request, stages }
})

it('用固定对照核对 UTF-8 字节、行尾和单映射网络字节序', () => {
  const plan = planDocument(title, '甲😀条款')
  assert.deepEqual(indexReceipt([plan], ['10000000-0000-0000-0000-000000000001']), {
    chunkCount: 1,
    contentSha256: 'ca3187d5b131dd5ea1acd2e44c1ba42128244cc3c233b0208d10f22f8f6baf9a',
    mappingCount: 1,
    mappingSha256: 'f1d1b58fd35402fd5192a67cfd8d7b16b3a329d70fdc38ba66ca604651f4c199',
  })
  assert.deepEqual(planDocument(title, body).chunk.anchor, {
    start_offset: 0,
    end_offset: Buffer.byteLength(body),
    start_line: 1,
    end_line: 3,
  })
  assert.strictEqual(planDocument(title, '😀\n').chunk.anchor.end_line, 1)
})

describe('上下文构建任务', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await harness.pg.exec('CREATE ROLE ce_source; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;')
    await harness.pg.exec(contextRoleSql(roles, null))
  })
  beforeEach(() => harness.truncateAllTables())
  afterAll(() => harness.close())

  it.effect('Outbox 仅传构建键、事件号和追踪，重复消费与同修订重建均不重复采纳', () => {
    const stub = createHatchetStub()
    return Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const source = yield* revision(1)
      const input = yield* request(source)
      const hatchet = yield* HatchetService
      yield* db.withTransaction(
        recordWorkflowIntents(
          db,
          hatchet,
          contextBuildTask,
          [
            {
              subjectId: input.buildId,
              dedupeKey: tupleKey(input.workspaceId, input.buildId),
              input,
            },
          ],
          'test-origin',
        ),
      )
      assert.lengthOf(stub.controller.enqueued, 1)
      const [job] = stub.controller.enqueued
      assert.isDefined(job)
      assert.strictEqual(job.taskName, 'context-engine.build')
      assert.strictEqual(job.traceId, 'test-origin')
      assert.isString(job.metadata?.['outboxEventId'])
      assert.deepEqual(job.input, { ...input, outboxEventId: job.metadata?.['outboxEventId'] })
      assert.isFalse(task.inputSchema.safeParse({ ...job.input, actorId: randomUUID() }).success)
      assert.deepEqual(yield* task.execute(job.input, ctx(1)).pipe(runtime(db)), {
        status: 'published',
      })
      assert.deepEqual(yield* task.execute(job.input, ctx(2)).pipe(runtime(db)), {
        status: 'active',
      })
      assert.deepEqual(yield* stages(input.buildId), [
        { stage: 'parse', status: 'done', attempt: 1, failure_kind: null },
        { stage: 'index', status: 'done', attempt: 1, failure_kind: null },
      ])
      const [indexed] =
        yield* db.executeRows(sql`SELECT g.chunk_count, p.terms @> ARRAY['甲','条款','原文'] AS indexed,
        k.content_sha256=p.content_sha256 AS matches
        FROM context_search_groups g JOIN context_search_chunks p USING(workspace_id,build_id,attempt)
        JOIN context_chunks k USING(workspace_id,build_id,attempt,ordinal,document_id,revision_id)
        WHERE g.build_id=${input.buildId}`)
      assert.deepEqual(indexed, { chunk_count: 1, indexed: true, matches: true })
      const second = yield* request(source)
      assert.deepEqual(yield* executeContextBuild(second).pipe(runtime(db)), {
        status: 'published',
      })
      assert.deepEqual(yield* db.executeRows(sql`SELECT revision_id FROM context_adoptions`), [
        { revision_id: source },
      ])
      assert.deepEqual(
        yield* db.executeRows(sql`
        SELECT k.content,to_jsonb(k.anchor) AS anchor,u.heading_path
        FROM context_chunks k JOIN context_chunk_units m USING (workspace_id, build_id, attempt, ordinal)
        JOIN context_evidence_units u ON u.workspace_id=m.workspace_id AND u.id=m.unit_id
        WHERE k.build_id=${second.buildId}`),
        [
          {
            content: body,
            anchor: {
              start_offset: 0,
              end_offset: Buffer.byteLength(body),
              start_line: 1,
              end_line: 3,
            },
            heading_path: [title],
          },
        ],
      )
      assert.lengthOf(yield* db.executeRows(sql`SELECT id FROM context_evidence_units`), 1)
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer, stub.layer]))
  })

  it.effect('有效租约延后重试，过期后接管，迟到任务不覆盖新修订', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const first = yield* request(yield* revision(1))
      yield* db.executeRows(
        sql`SELECT attempt FROM context_claim_stage(${first.workspaceId}, ${first.buildId}, 'parse')`,
      )
      const busy = yield* task.execute(first, ctx(1)).pipe(runtime(db), Effect.flip)
      assert.instanceOf(busy, RetryAfterError)
      assert.isAbove(busy.afterMs, 60_000)
      yield* db.executeRows(sql`UPDATE context_build_stages SET lease_until=clock_timestamp()
        WHERE build_id=${first.buildId} AND stage='parse'`)
      assert.deepEqual(yield* task.execute(first, ctx(2)).pipe(runtime(db)), {
        status: 'published',
      })
      assert.strictEqual((yield* stages(first.buildId))[0]?.['attempt'], 2)
      const next = yield* request(yield* revision(2))
      assert.deepEqual(yield* executeContextBuild(first).pipe(runtime(db)), {
        status: 'superseded',
      })
      assert.deepEqual(yield* executeContextBuild(next).pipe(runtime(db)), { status: 'published' })
      assert.deepEqual(yield* executeContextBuild(first).pipe(runtime(db)), {
        status: 'superseded',
      })
      assert.deepEqual(
        yield* db.executeRows(sql`SELECT active_build_id FROM context_publications`),
        [{ active_build_id: next.buildId }],
      )
      assert.deepEqual(
        yield* db.executeRows(
          sql`SELECT replaced_at IS NULL AS current FROM context_adoptions ORDER BY accepted_at`,
        ),
        [{ current: false }, { current: true }],
      )
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('映射整批漏写时回滚片段并登记重试，耗尽预算后保留旧发布', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const first = yield* request(yield* revision(1))
      const drop = Spy.effect(() => Effect.succeed([]))
      const fault = omitStatement(db, 'INSERT INTO public.context_chunk_units', drop)
      assert.instanceOf(
        yield* task.execute(first, ctx(1)).pipe(fault, Effect.flip),
        RetryAfterError,
      )
      assert.deepEqual(yield* stages(first.buildId), [
        { stage: 'parse', status: 'done', attempt: 1, failure_kind: null },
        {
          stage: 'index',
          status: 'retryable',
          attempt: 1,
          failure_kind: 'OPTIMISTIC_LOCK_CONFLICT',
        },
      ])
      assert.isEmpty(yield* db.executeRows(sql`SELECT ordinal FROM context_chunks`))
      assert.deepEqual(yield* task.execute(first, ctx(2)).pipe(runtime(db)), {
        status: 'published',
      })
      assert.deepEqual(yield* db.executeRows(sql`SELECT attempt FROM context_chunks`), [
        { attempt: 2 },
      ])
      const second = yield* request(yield* revision(2))
      const exhausted = yield* task.execute(second, ctx(task.retries + 1)).pipe(fault, Effect.flip)
      assert.notInstanceOf(exhausted, RetryAfterError)
      assert.strictEqual((yield* stages(second.buildId))[1]?.['status'], 'failed')
      const failure = yield* executeContextBuild(second).pipe(fault, Effect.flip)
      assert.strictEqual(failure.code, 'UNPROCESSABLE_ENTITY')
      assert.lengthOf(Spy.runs(drop), 2)
      assert.deepEqual(
        yield* db.executeRows(sql`SELECT active_build_id FROM context_publications`),
        [{ active_build_id: first.buildId }],
      )
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('发布未切换不算成功，重投仅重试发布，发布前复核发起人', () =>
    Effect.gen(function* () {
      const { db, actor, revision, request, stages } = yield* fixture()
      const input = yield* request(yield* revision(1))
      const drop = Spy.effect(() => Effect.succeed([]))
      const wait = yield* task
        .execute(input, ctx(1))
        .pipe(omitStatement(db, 'public.context_publish_build', drop), Effect.flip)
      assert.instanceOf(wait, RetryAfterError)
      assert.lengthOf(Spy.runs(drop), 1)
      const done = yield* stages(input.buildId)
      assert.deepEqual(
        done.map((row) => row['status']),
        ['done', 'done'],
      )
      const authz = yield* AuthzService
      const deny = Spy.effect(() =>
        db
          .executeRows(sql`UPDATE public."user" SET status='disabled' WHERE id=${actor}`)
          .pipe(Effect.asVoid),
      )
      const denied = yield* executeContextBuild(input).pipe(
        runtime(db),
        Effect.provideService(AuthzService, {
          ...authz,
          authorize: (input) =>
            authz.authorize(input).pipe(Effect.andThen(db.onAfterCommit(deny()))),
        }),
        Effect.flip,
      )
      assert.strictEqual(denied.code, 'ACCOUNT_DISABLED')
      assert.lengthOf(Spy.runs(deny), 1)
      assert.isEmpty(yield* db.executeRows(sql`SELECT revision_id FROM context_adoptions`))
      yield* db.executeRows(sql`UPDATE public."user" SET status='active' WHERE id=${actor}`)
      assert.deepEqual(yield* task.execute(input, ctx(3)).pipe(runtime(db)), {
        status: 'published',
      })
      assert.deepEqual(yield* stages(input.buildId), done)
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('拒绝错误版本、指纹和跨空间构建键，略过过期或已撤销的目标', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const source = yield* revision(1)
      for (const options of [
        ['text-v2'],
        ['text-v1', 'other'],
        ['text-v1', 'document-v1', hash('sha256', '错误')],
      ] as const) {
        const input = yield* request(source, ...options)
        const error = yield* executeContextBuild(input).pipe(runtime(db), Effect.flip)
        assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
        assert.strictEqual((yield* stages(input.buildId))[0]?.['status'], 'failed')
      }
      const revoked = yield* request(source)
      const missing = yield* executeContextBuild({ ...revoked, workspaceId: randomUUID() }).pipe(
        runtime(db),
        Effect.flip,
      )
      assert.strictEqual(missing.code, 'NOT_FOUND')
      yield* db.executeRows(
        sql`UPDATE context_revisions SET revoked_at=clock_timestamp() WHERE id=${source}`,
      )
      assert.deepEqual(yield* executeContextBuild(revoked).pipe(runtime(db)), { status: 'revoked' })
      const expired = yield* request(yield* revision(2, true))
      assert.deepEqual(yield* executeContextBuild(expired).pipe(runtime(db)), { status: 'expired' })
      assert.isEmpty(yield* db.executeRows(sql`SELECT id FROM context_evidence_units`))
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('解析中断先交还租约，重投不会误判成功', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const input = yield* request(yield* revision(1))
      const cancel = Spy.effect(() => Effect.interrupt)
      const exit = yield* executeContextBuild(input).pipe(
        omitStatement(db, 'public.context_write_units', cancel),
        Effect.exit,
      )
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      assert.lengthOf(Spy.runs(cancel), 1)
      assert.deepEqual((yield* stages(input.buildId))[0], {
        stage: 'parse',
        status: 'retryable',
        attempt: 1,
        failure_kind: 'INTERRUPTED',
      })
      assert.deepEqual(yield* executeContextBuild(input).pipe(runtime(db)), { status: 'published' })
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('原文读取后租约被接管，迟到的完成和失败回执都不能覆盖新尝试', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const input = yield* request(yield* revision(1))
      const authz = yield* AuthzService
      const takeOver = Spy.effect(() =>
        db
          .executeRows(sql`UPDATE context_build_stages SET lease_until=clock_timestamp()
          WHERE build_id=${input.buildId} AND stage='parse'`)
          .pipe(
            Effect.andThen(
              db.executeRows(sql`SELECT attempt FROM context_claim_stage(
            ${input.workspaceId}, ${input.buildId}, 'parse')`),
            ),
            Effect.asVoid,
          ),
      )
      const late = yield* executeContextBuild(input).pipe(
        runtime(db),
        Effect.provideService(AuthzService, {
          ...authz,
          authorize: (input) =>
            authz.authorize(input).pipe(Effect.andThen(db.onAfterCommit(takeOver()))),
        }),
        Effect.flip,
      )
      assert.strictEqual(late.code, 'OPTIMISTIC_LOCK_CONFLICT')
      assert.strictEqual(late.why, '尝试已被接替')
      assert.lengthOf(Spy.runs(takeOver), 1)
      assert.deepEqual((yield* stages(input.buildId))[0], {
        stage: 'parse',
        status: 'running',
        attempt: 2,
        failure_kind: null,
      })
      assert.isEmpty(yield* db.executeRows(sql`SELECT id FROM context_evidence_units`))
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )

  it.effect('单元写入没有返回行时留在解析阶段重试', () =>
    Effect.gen(function* () {
      const { db, revision, request, stages } = yield* fixture()
      const input = yield* request(yield* revision(1))
      const drop = Spy.effect(() => Effect.succeed([]))
      const error = yield* task
        .execute(input, ctx(1))
        .pipe(omitStatement(db, 'public.context_write_units', drop), Effect.flip)
      assert.instanceOf(error, RetryAfterError)
      assert.lengthOf(Spy.runs(drop), 1)
      assert.deepEqual(yield* stages(input.buildId), [
        { stage: 'parse', status: 'retryable', attempt: 1, failure_kind: 'INTERNAL_SERVER_ERROR' },
        { stage: 'index', status: 'pending', attempt: 0, failure_kind: null },
      ])
      assert.deepEqual(yield* task.execute(input, ctx(2)).pipe(runtime(db)), {
        status: 'published',
      })
    }).pipe(Effect.provide([harness.dbLayer, AuthzService.layer])),
  )
})

it('同级标题精确切分，代码伪标题和例外随主条款交付，前言有约束时不拆', () => {
  const source =
    '# 操作手册\r\n\r\n## 领用\r\n📎 原件到场。\r\n## 例外\r\n可代办。\r\n## 归还\r\n~~~\r\n## 样例\r\n~~~\r\n'
  const parts = sections('手册', source)
  assert.lengthOf(parts, 2)
  assert.deepEqual(parts[1]!.unit.heading_path, ['手册', '操作手册', '归还'])
  assert.equal(parts[1]!.chunk.anchor.start_line, 7)
  assert.equal(parts.map((p) => p.chunk.content).join(''), source)
  for (const { chunk } of parts) {
    assert.equal(
      Buffer.from(source).subarray(chunk.anchor.start_offset, chunk.anchor.end_offset).toString(),
      chunk.content,
    )
  }
  assert.lengthOf(sections('手册', '全篇仅限在岗人员。\n' + source), 1)
  assert.lengthOf(sections('手册', source + '~~~'), 1)
})
