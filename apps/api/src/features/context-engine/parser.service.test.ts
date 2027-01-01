import { execFile } from 'node:child_process'
import { hash, randomUUID } from 'node:crypto'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { expect, it } from 'vitest'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { localParser } from '#testing/context-engine/legacy-parser'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/redis.stub'
import { ContextAssessmentSchema, ContextUploadSchema } from '@verluma/contract'

import { contextRoleSql } from '../../../../../libs/db/src/context-engine/policy.ts'
import { ContextDatabase } from './ports.ts'
import { executeContextBuild } from './provisioning.ts'
import { ContextEngine, createDocument, inspectBuild, upload } from './service.ts'

const python = process.env['VERLUMA_TEST_CONTEXT_PARSER_PYTHON']
const cases = [
  ['normal', 'docx', false],
  ['sdtTable', 'docx', true],
  ['sdtCellParagraph', 'docx', true],
  ['sdtRun', 'docx', true],
  ['nested', 'docx', true],
  ['plain', 'pdf', false],
  ['stamp', 'pdf', true],
  ['vector', 'pdf', true],
  ['annotation', 'pdf', true],
  ['border', 'pdf', false],
  ['grid', 'pdf', false],
] as const

it.skipIf(!python)(
  '真实原件发布后，内容控件和未识别图形在清单与回读中均提示复核，普通表格与页框仍可摘录',
  async ({ onTestFinished }) => {
    const base = new URL('../../infra/context-engine/', import.meta.url)
    const parser = await localParser(
      JSON.stringify({ python, script: fileURLToPath(new URL('parser.py', base)) }),
    )
    const { stdout } = await promisify(execFile)(
      python!,
      ['-I', '-B', fileURLToPath(new URL('parser_test.py', base)), '--review-v3-fixtures'],
      { env: {}, timeout: 10_000, maxBuffer: 512 * 1024 },
    )
    const samples = z.record(z.string(), z.string()).parse(JSON.parse(stdout))
    const harness = await createPgliteTestHarness()
    onTestFinished(() => harness.close())
    const roles = {
      app: 'app_user',
      source: 'ce_source',
      reader: 'ce_reader',
      revoker: 'ce_revoker',
      intake: 'ce_intake',
      worker: 'ce_worker',
      publisher: 'ce_publisher',
    }
    await harness.pg.exec(`CREATE ROLE ce_source; CREATE ROLE ce_reader; CREATE ROLE ce_revoker;
      CREATE ROLE ce_intake; CREATE ROLE ce_worker; CREATE ROLE ce_publisher;`)
    await harness.pg.exec(contextRoleSql(roles, null))
    const layer = Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      createHatchetStub(false).layer,
      redisLayerStub(),
    )
    const verify = Effect.gen(function* () {
      const db = yield* DbService
      const { documentId, collectionId } = yield* createDocument({ collectionName: '原件复核' })
      const [workspace] = yield* db.executeRows<{ id: string }>(
        sql`SELECT id FROM context_workspaces WHERE is_default`,
      )
      let gridId = ''
      for (const [name, format, review] of cases) {
        const { buildId } = yield* upload(
          ContextUploadSchema.parse({
            documentId,
            requestKey: randomUUID(),
            title: '审批规则',
            format,
            base64: samples[name],
          }),
        )
        expect(yield* executeContextBuild({ workspaceId: workspace!.id, buildId })).toEqual({
          status: 'published',
        })
        if (name === 'grid') {
          gridId = buildId
        }
        const packet = ContextAssessmentSchema.parse(
          yield* ContextEngine.assess({
            version: 2,
            task: 'summary',
            query: '总结审批规则',
            collectionIds: [collectionId],
          }),
        )
        expect(packet).toMatchObject({
          status: review ? 'partial' : 'evidence',
          blocked: review,
          inventory: { complete: !review },
        })
        expect(packet.gaps.includes('review')).toBe(review)
        expect(packet.evidence).toHaveLength(1)
        const item = packet.evidence[0]!.item
        expect(yield* ContextEngine.readEvidence({ ref: item.ref })).toEqual(item)
        expect(item.reviewRequired).toBe(review)
        expect(packet.extracts.map((entry) => entry.quote)).toEqual(review ? [] : [item.text])
        const regions = item.locations.flatMap(({ source }) => {
          expect(source).toMatchObject({ format, reviewRequired: review })
          return source!.regions
        })
        const word =
          name === 'nested'
            ? '常规采购可直接报销\t"另行规定\n跨区采购\t禁止直接报销\n先经复核\n\n\n附审批单"'
            : '常规采购 ID-A001 可直接报销。\n跨区采购\t禁止直接报销'
        const pdf = 'PERMIT ID-A001 APPROVED' + (name === 'grid' ? '\nITEM\tLIMIT\nTAXI\t50' : '')
        expect(item.text).toEqual(format === 'docx' ? word : pdf)
        expect(regions.at(-1)).toMatchObject(
          format === 'docx'
            ? { kind: 'paragraph', paragraph: name === 'nested' ? 1 : 2, tableRow: 1 }
            : { kind: 'page', page: 1, method: 'native' },
        )
        expect(regions).toHaveLength(name === 'nested' ? 1 : item.text.split('\n').length)
      }
      const pdfSha256 = hash('sha256', Buffer.from(samples['grid']!, 'base64'))
      const input = { documentId, buildId: gridId, includeChunks: true, pdfSha256 }
      const verified = yield* inspectBuild(input)
      expect(verified.pdfMatches).toBe(true)
      expect(JSON.stringify(verified)).not.toContain(pdfSha256)
      expect((yield* inspectBuild({ ...input, pdfSha256: '0'.repeat(64) })).pdfMatches).toBe(false)
      expect((yield* Effect.flip(inspectBuild({ ...input, includeChunks: false }))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const id = randomUUID()
        const sessionId = randomUUID()
        yield* db.executeRows(sql`INSERT INTO public."user"(id,username,name,is_super_admin)
          VALUES (${id},${id},'原件解析测试',true)`)
        yield* db.executeRows(sql`INSERT INTO public."session"(id,user_id,token,expires_at)
          VALUES (${sessionId},${id},${randomUUID()},clock_timestamp()+interval '1 hour')`)
        const user = yield* loadPrincipalFromDb(id, true)
        if (!user) {
          return yield* Effect.die('未加载测试主体')
        }
        yield* verify.pipe(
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
  },
  60_000,
)
