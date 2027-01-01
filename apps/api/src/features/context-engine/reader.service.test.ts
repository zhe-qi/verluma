import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { DbService } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { CurrentRequestContext } from '#shared/request-context'
import { identity, publishedHarness } from '#testing/context-engine/published-harness'
import { ContextReaderCatalogSchema } from '@verluma/contract'

import { ContextDatabase } from './ports.ts'
import { executeContextBuild } from './provisioning.ts'
import {
  catalog,
  createDocument,
  readerCatalog,
  readEvidence,
  revokeRevision,
  submitRevision,
} from './service.ts'

const setup = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const editor = yield* identity()
  const reader = yield* identity()
  yield* db.executeRows(
    sql`UPDATE roles SET permissions=ARRAY['context:read'] WHERE id=${reader.role}`,
  )
  const create = () => editor.as(createDocument({ collectionName: '同名管理集合' }))
  const publish = Effect.fnUntraced(function* (documentId: string, title: string) {
    const { revisionId, buildId } = yield* editor.as(
      submitRevision({
        documentId,
        title,
        requestKey: randomUUID(),
        body: '# 第一节\n仅限本地的正文。\n## 第二节\n这份资料有多个段落。',
      }),
    )
    const [space] = yield* db.executeRows<{ workspaceId: string }>(
      sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
    )
    assert.deepEqual(yield* executeContextBuild({ ...space!, buildId }), { status: 'published' })
    return revisionId
  })
  const browse = (cursor?: string) => reader.as(readerCatalog({ cursor }))
  return { db, editor, reader, create, publish, browse }
})

it.effect(
  '读者按文档翻页，同名不合并，不读原文，复读同一页不延长十分钟有效期',
  () =>
    publishedHarness((pg) =>
      Effect.gen(function* () {
        const { db, editor, reader, browse, create, publish } = yield* setup()
        const empty = yield* browse()
        assert.isEmpty(empty.items)
        assert.isUndefined(empty.nextCursor)
        const offline = browse().pipe(Effect.provideService(ContextDatabase, undefined))
        assert.equal((yield* Effect.flip(offline)).code, 'UNPROCESSABLE_ENTITY')
        assert.equal((yield* Effect.flip(reader.as(catalog({ limit: 5 })))).code, 'FORBIDDEN')
        const expected: string[] = []
        for (let n = 0; n < 6; n++) {
          const { documentId } = yield* create()
          expected.push(yield* publish(documentId, '手册'))
        }
        const hidden = yield* create()
        yield* publish(hidden.documentId, '隐藏的集合')
        yield* db.executeRows(
          sql`UPDATE context_collections SET audience='roles' WHERE id=${hidden.collectionId}`,
        )
        const pending = yield* create()
        yield* editor.as(
          submitRevision({
            documentId: pending.documentId,
            title: '待发布',
            body: '不能列入目录。',
            requestKey: randomUUID(),
          }),
        )
        assert.equal((yield* Effect.flip(browse(empty.cursor))).code, 'UNPROCESSABLE_ENTITY')
        yield* Effect.promise(() =>
          pg.exec('REVOKE SELECT (body) ON context_revisions FROM ce_reader'),
        )
        const first = yield* browse()
        assert.deepEqual(ContextReaderCatalogSchema.parse(first), first)
        assert.lengthOf(first.items, 5)
        assert.isDefined(first.nextCursor)
        const second = yield* browse(first.nextCursor)
        assert.lengthOf(second.items, 1)
        assert.isUndefined(second.nextCursor)
        const items = [...first.items, ...second.items]
        assert.sameMembers(
          items.map((row) => row.revision),
          expected,
        )
        for (const row of items) {
          assert.deepEqual(row, {
            title: '手册',
            category: '文本',
            ref: row.ref,
            revision: row.revision,
          })
        }
        const state = yield* RedisService
        const positions = () => state.scanKeys({ prefix: 'context:reader:' })
        const before = yield* positions()
        const stored = yield* state.mget(...before.items.map((item) => item.key))
        assert.notMatch(JSON.stringify(stored), /手册|正文|同名管理集合|待发布|隐藏的集合/)
        yield* TestClock.adjust('9 minutes')
        assert.deepEqual(yield* browse(first.cursor), first)
        assert.deepEqual(yield* browse(second.cursor), second)
        const after = yield* positions()
        assert.lengthOf(after.items, before.items.length)
        assert.isTrue(after.items.every((item) => item.ttlSeconds === 60))
        yield* TestClock.adjust('1 minute')
        assert.equal((yield* Effect.flip(browse(first.cursor))).code, 'UNPROCESSABLE_ENTITY')
        assert.equal((yield* Effect.flip(browse(second.cursor))).code, 'UNPROCESSABLE_ENTITY')
        const fresh = yield* browse()
        assert.isDefined(fresh.nextCursor)
        yield* db.executeRows(
          sql`UPDATE context_documents SET enabled=false WHERE id=(
            SELECT document_id FROM context_revisions WHERE id=${expected[0]!}
          )`,
        )
        assert.equal((yield* Effect.flip(browse(fresh.nextCursor))).code, 'UNPROCESSABLE_ENTITY')
        assert.lengthOf((yield* browse()).items, 5)
      }),
    ),
  60000,
)

it.effect(
  '跨会话、换版、交付中收窄受众、撤销与功能撤权时拒绝旧页和旧引用',
  () =>
    publishedHarness(
      Effect.gen(function* () {
        const { db, editor, reader, browse, create, publish } = yield* setup()
        const { documentId } = yield* create()
        const old = yield* publish(documentId, '旧版')
        const first = yield* browse()
        const ref = first.items[0]!.ref
        const open = () => reader.as(readEvidence({ ref }))
        assert.equal((yield* open()).revision, old)
        const otherSession = randomUUID()
        yield* db.executeRows(sql`INSERT INTO "session"(id,user_id,token,expires_at) VALUES
          (${otherSession},${reader.id},${randomUUID()},clock_timestamp()+interval '1 hour')`)
        const replay = readerCatalog({ cursor: first.cursor })
        const elsewhere = replay.pipe(
          Effect.updateService(
            CurrentRequestContext,
            (ctx) => ctx && { ...ctx, sessionId: otherSession },
          ),
        )
        assert.equal((yield* Effect.flip(reader.as(elsewhere))).code, 'UNPROCESSABLE_ENTITY')
        assert.equal((yield* Effect.flip(editor.as(replay))).code, 'UNPROCESSABLE_ENTITY')
        const revisionId = yield* publish(documentId, '新版')
        assert.equal((yield* Effect.flip(browse(first.cursor))).code, 'UNPROCESSABLE_ENTITY')
        assert.equal((yield* Effect.flip(open())).code, 'UNPROCESSABLE_ENTITY')
        const latest = yield* browse()
        assert.equal(latest.items[0]!.revision, revisionId)
        // 暂存位置发生在首次读事务提交后，模拟切换受众恰好先于最终交付。
        const duringChange = browse().pipe(
          Effect.updateService(RedisService, (state) => ({
            ...state,
            set: (key, value, ttl) =>
              state
                .set(key, value, ttl)
                .pipe(
                  Effect.tap(() =>
                    db.executeRows(
                      sql`UPDATE context_documents SET audience='roles' WHERE id=${documentId}`,
                    ),
                  ),
                ),
          })),
        )
        assert.equal((yield* Effect.flip(duringChange)).code, 'UNPROCESSABLE_ENTITY')
        assert.isEmpty((yield* browse()).items)
        assert.equal((yield* Effect.flip(browse(latest.cursor))).code, 'UNPROCESSABLE_ENTITY')
        yield* db.executeRows(
          sql`UPDATE context_documents SET audience='inherit' WHERE id=${documentId}`,
        )
        const restored = yield* browse()
        assert.lengthOf(restored.items, 1)
        yield* editor.as(revokeRevision({ documentId, revisionId }))
        assert.isEmpty((yield* browse()).items)
        assert.equal((yield* Effect.flip(browse(restored.cursor))).code, 'UNPROCESSABLE_ENTITY')
        yield* db.executeRows(
          sql`UPDATE roles SET permissions=ARRAY['context:write'] WHERE id=${reader.role}`,
        )
        assert.equal((yield* Effect.flip(browse())).code, 'FORBIDDEN')
        assert.equal((yield* Effect.flip(browse(restored.cursor))).code, 'FORBIDDEN')
      }),
    ),
  60000,
)
