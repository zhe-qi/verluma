// module:template
import { execFile } from 'node:child_process'
// endmodule
import { randomUUID } from 'node:crypto'
// module:template
import process from 'node:process'
// endmodule
// module:template
import { fileURLToPath } from 'node:url'
// endmodule
// module:template
import { promisify } from 'node:util'
// endmodule

import { sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { expect, it } from 'vitest'
// module:template
import { z } from 'zod'
// endmodule

import { AuthzService } from '#infra/authz.layer'
import type { ContextParser } from '#infra/context-engine/parse'
import { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { RedisService } from '#infra/redis.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
// module:template
import { localParser } from '#testing/context-engine/legacy-parser'
// endmodule
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/redis.stub'
import {
  ContextAssessmentSchema,
  ContextViewSchema,
  type ContextAssessment,
} from '@verluma/contract'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'
import { asWorker, ContextDatabase } from './ports.ts'
import { executeContextBuild, indexReceipt, planDocument } from './provisioning.ts'
import { workerRepo } from './queries.ts'
import { makeContextRepository } from './repo.ts'
import { ContextEngine, createDocument, rebuild, submitRevision, upload } from './service.ts'

const roles = {
  app: 'app_user',
  source: 'ce_source',
  reader: 'ce_reader',
  revoker: 'ce_revoker',
  intake: 'ce_intake',
  worker: 'ce_worker',
  publisher: 'ce_publisher',
}

async function withFiles<E>(
  program: Effect.Effect<
    void,
    E,
    DbService | CurrentActor | AuthzService | HatchetService | RedisService
  >,
  parser?: ContextParser,
) {
  const harness = await createPgliteTestHarness()
  try {
    await harness.pg.exec(
      'CREATE ROLE ce_source; CREATE ROLE ce_reader; CREATE ROLE ce_revoker; CREATE ROLE ce_intake; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;',
    )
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
        const id = randomUUID()
        const sessionId = randomUUID()
        yield* db.executeRows(sql`INSERT INTO public."user"(id,username,name,is_super_admin)
      VALUES (${id},${id},'文档构建测试',true)`)
        yield* db.executeRows(sql`INSERT INTO public."session"(id,user_id,token,expires_at)
      VALUES (${sessionId},${id},${randomUUID()},clock_timestamp()+interval '1 hour')`)
        const user = yield* loadPrincipalFromDb(id, true)
        if (!user) {
          return yield* Effect.die('未加载测试主体')
        }
        yield* program.pipe(
          Effect.provideService(ContextDatabase, { db, roles, parser, wakeup: () => Effect.void }),
          Effect.provideService(CurrentActor, user),
          Effect.provideService(CurrentRequestContext, {
            user,
            sessionId,
            traceId: randomUUID(),
            authMode: 'cookie',
            ipAddress: null,
            userAgent: null,
          }),
        )
      }).pipe(Effect.provide(layer)),
    )
  } finally {
    await harness.close()
  }
}

const fixture = Effect.fnUntraced(function* (collectionName: string) {
  const db = yield* DbService
  const { documentId, collectionId } = yield* createDocument({ collectionName })
  const [workspace] = yield* db.executeRows<{ id: string }>(
    sql`SELECT id FROM context_workspaces WHERE is_default`,
  )
  const workspaceId = workspace!.id
  const build = (buildId: string) => executeContextBuild({ workspaceId, buildId })
  return { db, documentId, collectionId, workspaceId, build }
})

function checkQuote(packet: ContextAssessment, body: string) {
  return Effect.gen(function* () {
    expect(packet.evidence.length).toBeGreaterThan(0)
    const item = packet.evidence[0]!.item
    expect(item.reviewRequired).toBe(false)
    expect(packet.extracts[0]?.quote).toBe(item.text)
    expect(yield* ContextEngine.readEvidence({ ref: item.ref })).toEqual(item)
    const bytes = Buffer.from(body)
    expect(
      item.locations
        .map(({ range }) => bytes.toString('utf8', range!.fromByte, range!.toByte))
        .join('\n'),
    ).toBe(item.text)
    return item.text
  })
}

it('父子切点两侧的否定和金额以原句核验，预算不够时不得交付半句', async () => {
  await withFiles(
    Effect.gen(function* () {
      const { documentId, collectionId, build } = yield* fixture('费用')
      const publish = Effect.fnUntraced(function* (body: string) {
        const receipt = yield* upload({
          documentId,
          requestKey: randomUUID(),
          title: '费用',
          format: 'txt',
          base64: Buffer.from(body).toString('base64'),
        })
        expect(yield* build(receipt.buildId)).toEqual({ status: 'published' })
      })
      const lookup = Effect.fnUntraced(function* (query: string, maxBytes?: number) {
        return ContextAssessmentSchema.parse(
          yield* ContextEngine.assess({
            version: 2,
            task: 'lookup',
            query,
            collectionIds: [collectionId],
            ...(maxBytes && { budget: { maxBytes } }),
          }),
        )
      })
      for (const size of [1536, 4608]) {
        for (const sentence of [
          '允许 ID-A001 报销',
          '超过 500.25 元才允许 ID-A001 报销',
          '超过 500.25 元需附 ID-A001',
        ]) {
          for (const shift of [-1, 0, 1]) {
            const body = '甲'.repeat(size / 3 - 1 + shift) + '不' + sentence + '。'
            yield* publish(body)
            const packet = yield* lookup(sentence)
            expect.soft(packet.blocked).toBe(true)
            expect.soft(yield* checkQuote(packet, body)).toContain('不' + sentence + '。')
            expect.soft(yield* lookup('ID-A001', 1024)).toMatchObject({
              blocked: true,
              extracts: [],
              gaps: expect.arrayContaining(['budget']),
            })
          }
          const positive = '甲'.repeat(size / 3 - 1) + '。' + sentence + '。'
          yield* publish(positive)
          const accepted = yield* lookup(sentence)
          expect(accepted.blocked).toBe(false)
          expect(yield* checkQuote(accepted, positive)).toContain(sentence + '。')
        }
      }
      for (const n of [0, 1535]) {
        for (const sentence of ['不\n允许 ID-A001 报销。', '允许 ID-A001 报销\r\n的说法有误。']) {
          const body = '甲'.repeat(n) + sentence
          yield* publish(body)
          const packet = yield* lookup('允许 ID-A001 报销')
          expect.soft(packet.blocked).toBe(true)
          expect.soft(yield* checkQuote(packet, body)).toContain(sentence)
        }
      }
      const claim = 'ID-A001 报销上限为 500 元'
      const length = 4608 - Buffer.byteLength('。' + claim)
      const body =
        '甲'.repeat(Math.floor(length / 3)) + ' '.repeat(length % 3) + '。' + claim + '的说法有误。'
      yield* publish(body)
      const denied = yield* lookup(claim)
      expect.soft(denied.blocked).toBe(true)
      expect.soft(yield* checkQuote(denied, body)).toContain(claim + '的说法有误。')
      const amount = 'ID-A001 报销上限为多少元'
      const disputed = yield* lookup(amount)
      expect(disputed.blocked).toBe(true)
      expect(yield* checkQuote(disputed, body)).toContain(claim + '的说法有误。')
      const valid = body.replace('的说法有误。', '。')
      yield* publish(valid)
      const priced = yield* lookup(amount)
      expect(priced.blocked).toBe(false)
      expect(yield* checkQuote(priced, valid)).toContain(claim + '。')

      const last = '允许 ID-C003 报销。'
      const mixed = '甲'.repeat(23_000) + '不允许 ID-B002 报销。' + last
      yield* publish(mixed)
      expect(yield* lookup('ID-B002')).toMatchObject({
        blocked: true,
        extracts: [],
        gaps: expect.arrayContaining(['budget']),
      })
      const independent = yield* lookup('允许 ID-C003 报销')
      expect(independent.blocked).toBe(false)
      expect(yield* checkQuote(independent, mixed)).toBe(last)
    }),
  )
}, 30_000)

it('Markdown 原件和粘贴的层级范围随最终引用回读，跨章不带入', async () => {
  await withFiles(
    Effect.gen(function* () {
      const { documentId, build } = yield* fixture('适用范围')
      for (const [scope, next] of [
        ['- **适用范围**：\n  - 仅限研发部\n  - 不含实习生', ''],
        ['## 适用范围\n仅限研发部\n不含实习生', ''],
        ['## **一、适用范围：**\n- 仅限研发部\n- 不含实习生', ''],
        [
          '- **适用范围**：研发部\n  - 不含实习生\n  - 外聘人员除外',
          '\n# 其他\nID-B002 另行处理。',
        ],
      ] as const) {
        const body = '# 制度\n' + scope + '\n## 标准\n差旅费 ID-A001 可以直接报销。' + next
        for (const paste of [false, true]) {
          const input = { documentId, requestKey: randomUUID(), title: '制度' }
          const file = paste
            ? yield* submitRevision({ ...input, body })
            : yield* upload({
                ...input,
                format: 'md',
                base64: Buffer.from(body).toString('base64'),
              })
          expect(yield* build(file.buildId)).toEqual({ status: 'published' })
          for (const query of next ? ['ID-A001', 'ID-B002'] : ['ID-A001']) {
            const packet = ContextAssessmentSchema.parse(
              yield* ContextEngine.assess({ version: 2, task: 'lookup', query }),
            )
            expect(packet.blocked).toBe(false)
            const quote = yield* checkQuote(packet, body)
            expect(quote).toContain(query)
            const scoped = query === 'ID-A001'
            expect(quote.includes(scope)).toBe(scoped)
            expect(/研发部|实习生|外聘人员/u.test(quote)).toBe(scoped)
            expect(
              packet.evidence[0]!.item.locations.some(
                ({ range }) => range!.first <= 2 && range!.last >= 4,
              ),
            ).toBe(scoped)
          }
        }
      }
    }),
  )
}, 30_000)

it('文件从构建到最终交付保持完整编号、例外、范围和可检索的列表，旧尝试按切分版本恢复或重建', async () => {
  await withFiles(
    Effect.gen(function* () {
      const { db, documentId, workspaceId, build } = yield* fixture('手册')
      const { id } = yield* CurrentActor
      const publish = Effect.fnUntraced(function* (body: string, format: 'md' | 'txt' = 'md') {
        const receipt = yield* upload({
          documentId,
          requestKey: randomUUID(),
          title: '制度',
          format,
          base64: Buffer.from(body).toString('base64'),
        })
        expect(yield* build(receipt.buildId)).toEqual({ status: 'published' })
        return receipt
      })
      const lookup = Effect.fnUntraced(function* (query: string) {
        return ContextAssessmentSchema.parse(
          yield* ContextEngine.assess({ version: 2, task: 'lookup', query }),
        )
      })
      for (const size of [1536, 4608]) {
        for (const [prefix, full] of [
          ['ORDER-001', 'ORDER-001-2'],
          ['/api/v2/docs', '/api/v2/docs/download'],
          ['--file-id', '--file-id-prefix'],
          ['ERR_BOX_403', 'ERR_BOX_4030'],
        ] as const) {
          const length = size - prefix.length
          yield* publish(
            '甲'.repeat(Math.floor(length / 3)) + ','.repeat(length % 3) + full + ' 已批准',
            'txt',
          )
          const real = yield* lookup(full)
          const missing = yield* lookup(prefix)
          expect.soft(real.status).toBe('evidence')
          expect.soft(real.extracts[0]?.quote).toContain(full)
          expect.soft(missing.blocked).toBe(true)
          expect.soft(missing.extracts.length).toBe(0)
        }
      }
      const query = 'ID-A001'
      const long = '--path/' + 'A'.repeat(512 * 1024) + '/ORDER-001-2\n尾部 ID-A001'
      yield* publish(long, 'txt')
      expect(yield* lookup('ORDER-001-2')).toMatchObject({ blocked: true, extracts: [] })
      expect(yield* checkQuote(yield* lookup(query), long)).toBe('尾部 ID-A001')
      yield* publish('# 报销\n旅费 ID-A001 可以直接报销。\n## 例外\n### 跨区出差\n禁止直接报销。')
      const nested = yield* lookup(query)
      expect(nested.evidence[0]?.item.text).toContain('跨区出差\n禁止直接报销。')
      expect(nested.extracts[0]?.quote).toBe(nested.evidence[0]?.item.text)
      yield* publish(
        '# 制度\n## 报销标准\n### 住宿\nID-A001 可以报销。\n### 出行\nID-B002 可以报销。\n### 例外\n机票限经济舱。\n## 例外\n### 跨区\n须先经财务审核。',
      )
      const lodging = yield* lookup(query)
      expect(lodging.extracts[0]?.quote).toContain('### 跨区\n须先经财务审核。')
      expect(lodging.extracts[0]?.quote).not.toContain('机票')
      yield* publish(
        '# 制度\n适用范围：\n- 仅限研发部\n- 不含实习生\n## 标准\n差旅费 ID-A001 可以直接报销。',
      )
      const scoped = yield* lookup(query)
      expect(scoped.evidence[0]?.item.text).toContain('适用范围：\n- 仅限研发部\n- 不含实习生')
      expect(scoped.extracts[0]?.quote).toBe(scoped.evidence[0]?.item.text)
      yield* publish('# 制度\n适用范围：\n## 标准\n差旅费 ID-A001 可以直接报销。')
      expect(yield* lookup(query)).toMatchObject({
        blocked: true,
        extracts: [],
        gaps: expect.arrayContaining(['review']),
      })

      for (const count of [32, 33]) {
        const rows = Array.from(
          { length: count },
          (_, i) => '* 数据项 ' + String(i).padStart(2, '0') + '\n' + '甲'.repeat(1530) + '\n',
        )
        yield* publish(rows.join('') + '目标编号 ID-A001')
        const fast = ContextViewSchema.parse(
          yield* ContextEngine.resolve({ version: 1, task: 'lookup', query }),
        )
        expect.soft(fast.coverage[0]?.result.status).toBe('supported')
        expect.soft((yield* lookup(query)).status).toBe('evidence')
        const body = '# 制度\n适用范围：研发部\n' + rows.join('') + '目标编号 ID-A001'
        yield* publish(body)
        const scopedView = ContextViewSchema.parse(
          yield* ContextEngine.resolve({ version: 1, task: 'lookup', query }),
        )
        expect.soft(scopedView.coverage[0]?.result.status).toBe('supported')
        expect.soft(scopedView.entries[0]?.text).toContain('适用范围：研发部')
        const packet = yield* lookup(query)
        expect(packet).toMatchObject({ status: 'evidence', blocked: false, gaps: [] })
        expect(packet.extracts[0]?.quote).toContain('适用范围：研发部')
        expect(yield* checkQuote(packet, body)).toContain('目标编号 ID-A001')
      }
      const notes = Array.from(
        { length: 33 },
        (_, i) => '[^' + i + ']: 需原件复核\n' + '甲'.repeat(1530) + '\n',
      )
      yield* publish(notes.join('') + '目标编号 ID-A001')
      expect(yield* lookup(query)).toMatchObject({
        blocked: true,
        extracts: [],
        gaps: expect.arrayContaining(['budget']),
      })

      const saved = yield* publish('甲乙\n')
      const pending = randomUUID()
      yield* db.executeRows(sql`SELECT build_id FROM context_request_build(
        ${workspaceId},${documentId},${saved.revisionId},${id},${randomUUID()},'utf8-v1','structure-v3',
        decode('c5aaec7d38e5f449df20cff7d5030c377840687397977125c907990a8cd08341','hex'),${pending})`)
      expect(yield* build(pending)).toEqual({ status: 'published' })
      expect(yield* build(pending)).toEqual({ status: 'active' })
      const upgraded = yield* rebuild({
        documentId,
        requestKey: randomUUID(),
        buildId: pending,
        expectedBuildId: pending,
      })
      expect(upgraded.revisionId).toBe(saved.revisionId)
      expect(yield* build(upgraded.buildId)).toEqual({ status: 'published' })
      for (const [splitter, digest] of [
        ['structure-v1', '62c9b7ba99649ef9563818a37261f34052ac752181d80799c2b3a8927a954da1'],
        ['structure-v2', 'c6e1bf92853b7eddfeeecbb9a148317eb19dc4b5e594452c51675e94a57adaa3'],
      ] as const) {
        const { revisionId, buildId: active } = yield* publish('甲乙\n')
        // 固定旧版真实指纹，复现部署时队列里仍有已提交的旧版尝试。
        const requestLegacy = Effect.fnUntraced(function* () {
          const legacy = randomUUID()
          yield* db.executeRows(sql`SELECT build_id FROM context_request_build(
          ${workspaceId},${documentId},${revisionId},${id},${randomUUID()},'utf8-v1',${splitter},
          decode(${digest},'hex'),${legacy})`)
          return legacy
        })
        const queued = yield* requestLegacy()
        const stale = yield* Effect.result(build(queued))
        const rejected = { _tag: 'Failure', failure: { code: 'UNPROCESSABLE_ENTITY' } }
        expect(stale).toMatchObject(rejected)
        expect(
          yield* db.executeRows(sql`SELECT status, failure_kind FROM context_build_stages
        WHERE build_id=${queued} AND stage='parse'`),
        ).toEqual([{ status: 'failed', failure_kind: 'UNPROCESSABLE_ENTITY' }])
        // 此短文本在各个版本的位置和内容相同。用真实回执分别模拟只剩索引或只剩发布。
        const completeThrough = (legacy: string, stage: 'parse' | 'index') =>
          asWorker(
            'worker',
            Effect.fnUntraced(function* (workerDb) {
              const repo = workerRepo(workerDb)
              const attempt = (yield* repo.build({ workspaceId, buildId: legacy }))!
              const { worker } = yield* makeContextRepository(workerDb)
              const piece = planDocument('制度', '甲乙\n')
              const parse = (yield* repo.claim(attempt, 'parse'))!
              const units = yield* worker.insertUnits(attempt, [piece.unit])
              expect(yield* repo.completeParse(attempt, parse.attempt, piece.parseSha256)).toBe(
                true,
              )
              if (stage === 'parse') {
                return
              }
              const ids = units.map((unit) => unit.id)
              const index = (yield* repo.claim(attempt, 'index'))!
              yield* worker.insertChunks({ ...attempt, attempt: index.attempt }, [piece.chunk])
              yield* repo.mapUnits(attempt, index.attempt, ids)
              expect(
                yield* repo.completeIndex(attempt, index.attempt, indexReceipt([piece], ids)),
              ).toBe(true)
            }),
          )
        const parsed = yield* requestLegacy()
        yield* completeThrough(parsed, 'parse')
        expect(yield* Effect.result(build(parsed))).toMatchObject(rejected)
        expect(
          yield* db.executeRows(sql`SELECT status, failure_kind FROM context_build_stages
        WHERE build_id=${parsed} AND stage='index'`),
        ).toEqual([{ status: 'failed', failure_kind: 'UNPROCESSABLE_ENTITY' }])
        const legacy = yield* requestLegacy()
        yield* completeThrough(legacy, 'index')
        expect(yield* Effect.result(build(legacy))).toMatchObject(rejected)
        expect(
          yield* db.executeRows(sql`SELECT active_build_id,desired_build_id FROM context_publications
        WHERE document_id=${documentId}`),
        ).toEqual([{ active_build_id: active, desired_build_id: legacy }])
        const current = yield* rebuild({
          documentId,
          requestKey: randomUUID(),
          buildId: legacy,
          expectedBuildId: legacy,
        })
        expect(current.revisionId).toBe(revisionId)
        expect(yield* build(current.buildId)).toEqual({ status: 'published' })
        expect(
          yield* db.executeRows(sql`SELECT splitter_version,encode(config_sha256,'hex') AS digest
        FROM context_builds WHERE id=${current.buildId}`),
        ).toEqual([
          {
            splitter_version: 'structure-v4',
            digest: 'c37dbfd0a8e39d123d4156a35591a947e5c70e998e14c2c67006991d6aaba83d',
          },
        ])
      }
    }),
  )
}, 30_000)

it('旧的 text-v1 任务仍按原协议构建、发布和重复消费', async () => {
  await withFiles(
    Effect.gen(function* () {
      const { db, documentId, workspaceId, build } = yield* fixture('旧资料')
      const { id } = yield* CurrentActor
      const revisionId = randomUUID()
      const first = '# 甲章\n第一条 ID-A001\n'
      const second = '# 乙章\n第二条 ID-B002'
      const body = first + second
      const plan = planDocument('旧手册', body)
      // 旧修订没有文件原件或 source_map。新的粘贴入口已经不能创建这种修订。
      yield* db.executeRows(sql`INSERT INTO context_revisions(
        workspace_id,document_id,id,revision_no,title,body)
        VALUES (${workspaceId},${documentId},${revisionId},1,'旧手册',${body})`)
      for (const [splitter, contents] of [
        ['document-v1', [body]],
        ['section-v1', [first, second]],
      ] as const) {
        const buildId = randomUUID()
        yield* db.executeRows(sql`SELECT build_id FROM context_request_build(
          ${workspaceId},${documentId},${revisionId},${id},${randomUUID()},'text-v1',${splitter},
          decode(${plan.configSha256},'hex'),${buildId})`)
        expect(yield* build(buildId)).toEqual({ status: 'published' })
        expect(yield* build(buildId)).toEqual({ status: 'active' })
        const rows = yield* db.executeRows<{ content: string }>(sql`
          SELECT content FROM context_chunks WHERE build_id=${buildId} ORDER BY ordinal`)
        expect(rows.map((row) => row.content)).toEqual(contents)
      }
    }),
  )
}, 30_000)

// module:template
const python = process.env['VERLUMA_TEST_CONTEXT_PARSER_PYTHON']
it.skipIf(!python)(
  '原件经独立解析进程、构建和清单交付，Word 子表和小面积印章不能静默成为依据',
  async () => {
    const base = new URL('../../infra/context-engine/', import.meta.url)
    const script = fileURLToPath(new URL('parser.py', base))
    await expect(
      localParser(JSON.stringify({ python, script: script + '.missing' })),
    ).rejects.toThrow('文件解析器自检失败')
    const abort = new AbortController()
    const pending = localParser(JSON.stringify({ python, script }), abort.signal)
    abort.abort(new Error('取消自检'))
    await expect(pending).rejects.toThrow('取消自检')
    const parser = await localParser(JSON.stringify({ python, script }))
    expect(parser.formats).toEqual(['pdf', 'xlsx', 'png', 'jpeg', 'docx', 'pptx'])
    const { stdout } = await promisify(execFile)(
      python!,
      ['-I', '-B', fileURLToPath(new URL('parser_test.py', base)), '--review-fixtures'],
      {
        env: {},
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      },
    )
    const fixtures = z
      .strictObject({ nested: z.string(), stamp: z.string(), plain: z.string() })
      .parse(JSON.parse(stdout))
    const { stdout: word } = await promisify(execFile)(
      python!,
      [
        '-I',
        '-B',
        '-c',
        `
from docx import Document
from io import BytesIO
from sys import stdout
doc = Document()
doc.add_heading("制度", level=1)
doc.add_paragraph("适用范围：研发部")
doc.add_paragraph("不含实习生")
doc.add_heading("标准", level=2)
doc.add_paragraph("差旅费 ID-A001 可以直接报销。")
data = BytesIO()
doc.save(data)
stdout.buffer.write(data.getvalue())
`,
      ],
      { env: {}, encoding: 'buffer', timeout: 10_000, maxBuffer: 128 * 1024 },
    )
    await withFiles(
      Effect.gen(function* () {
        const { documentId, build } = yield* fixture('审批规则')
        for (const key of ['nested', 'stamp', 'plain'] as const) {
          const file = yield* upload({
            documentId,
            requestKey: randomUUID(),
            title: '审批规则',
            format: key === 'nested' ? 'docx' : 'pdf',
            base64: fixtures[key],
          })
          expect(yield* build(file.buildId)).toEqual({ status: 'published' })
          const packet = ContextAssessmentSchema.parse(
            yield* ContextEngine.assess({ version: 2, task: 'summary', query: '总结审批规则' }),
          )
          expect(packet.evidence[0]?.item.text).toContain(
            key === 'nested' ? '禁止直接报销' : 'PERMIT ID-A001 APPROVED',
          )
          const review = key !== 'plain'
          expect(packet).toMatchObject({
            status: review ? 'partial' : 'evidence',
            blocked: review,
            inventory: { complete: !review },
          })
          expect(packet.extracts).toHaveLength(review ? 0 : 1)
          expect(packet.gaps.includes('review')).toBe(review)
        }
        const receipt = yield* upload({
          documentId,
          requestKey: randomUUID(),
          title: '制度',
          format: 'docx',
          base64: word.toString('base64'),
        })
        expect(yield* build(receipt.buildId)).toEqual({ status: 'published' })
        const packet = ContextAssessmentSchema.parse(
          yield* ContextEngine.assess({ version: 2, task: 'lookup', query: 'ID-A001' }),
        )
        expect(packet.blocked).toBe(false)
        const body = '制度\n适用范围：研发部\n不含实习生\n标准\n差旅费 ID-A001 可以直接报销。'
        expect.soft(yield* checkQuote(packet, body)).toContain('适用范围：研发部\n不含实习生')
        expect(
          packet.evidence[0]!.item.locations.flatMap((loc) => loc.source?.regions ?? []),
        ).toContainEqual(expect.objectContaining({ kind: 'paragraph', paragraph: 3 }))
      }),
      parser,
    )
  },
  45_000,
)
// endmodule
