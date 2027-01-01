import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { expect, it, vi } from 'vitest'

import { openParsers } from '#infra/context-engine/components'
import type { ContextParser } from '#infra/context-engine/parse'
import { DbService } from '#infra/db.layer'
import { identity, publishedHarness } from '#testing/context-engine/published-harness'
import type { ContextFileFormat } from '@verluma/contract'

import { tableComponents } from '../../composition/table-components.gen.ts'
import { ContextDatabase } from './ports.ts'
import { executeContextBuild } from './provisioning.ts'
import { catalog, ContextEngine, createDocument, upload } from './service.ts'

const signal = new AbortController().signal

it.each([0, 1, 2, 3])('表格选择 %i 与文档服务逐格式开放、断开及恢复互不影响', async (mask) => {
  const csv = mask & 1 ? tableComponents.csv : undefined
  const xlsx = mask & 2 ? tableComponents.xlsx : undefined
  const tables = [...(csv ? ['csv'] : []), ...(xlsx ? ['xlsx'] : [])]
  const documents: ContextParser = { formats: [], parse: vi.fn<ContextParser['parse']>() }
  const { parser, close } = await openParsers({ csv, xlsx }, documents)
  try {
    const check = async (formats: ContextFileFormat[]) => {
      documents.formats = [...formats, 'csv', 'xlsx']
      expect(await parser.refresh!(signal)).toEqual([...tables, ...formats])
    }
    await check([])
    await check(['docx'])
    await check(['docx', 'pdf', 'pptx', 'png', 'jpeg'])
    await check([])
    await check(['pdf'])
    expect(documents.parse).not.toHaveBeenCalled()
  } finally {
    await close()
  }
})

async function samples() {
  const sources = new Map<'csv' | 'xlsx', Buffer>()
  if (tableComponents.csv) {
    sources.set('csv', Buffer.from('设备,数量\r\n水泵,42\r\n'))
  }
  if (tableComponents.xlsx) {
    const chunks: Buffer[] = []
    await tableComponents.xlsx.writeRows({
      sheets: [
        {
          name: '设备盘点',
          columns: [{ header: '设备' }, { header: '数量' }],
          rows: [['水泵', '42']],
        },
      ],
      output: {
        write: async (bytes) => {
          chunks.push(Buffer.from(bytes))
        },
      },
      limits: {
        maxInputBytes: 1 << 20,
        maxOutputBytes: 1 << 20,
        maxTempBytes: 64 << 20,
        maxUnzipBytes: 8 << 20,
        maxRows: 100,
        maxColumns: 20,
        maxSheets: 1,
        maxCells: 1000,
        maxFrameBytes: 4 << 20,
        timeoutMs: 10000,
        memoryBytes: 256 << 20,
        cpu: 1,
        maxProcesses: 1,
        maxQueue: 1,
        queueTimeoutMs: 1000,
      },
      signal,
    })
    sources.set('xlsx', Buffer.concat(chunks))
  }
  return sources
}

it('真实表格组件接入、移除后发布和回读，拒绝新解析但可核对原请求', async () => {
  const sources = await samples()
  const { parser, close } = await openParsers(tableComponents)
  try {
    await Effect.runPromise(
      publishedHarness(
        Effect.gen(function* () {
          const { as } = yield* identity()
          const db = yield* DbService
          const runtime = yield* ContextDatabase
          const installed = { ...runtime!, parser }
          const current = () => as(catalog({ limit: 10 }))
          const options = yield* current().pipe(Effect.provideService(ContextDatabase, installed))
          expect(options.formats).toEqual(['txt', 'md', ...sources.keys()])
          for (const [format, bytes] of sources) {
            const { documentId } = yield* as(createDocument({ collectionName: format }))
            const input = {
              documentId,
              format,
              title: '盘点' + format,
              base64: bytes.toString('base64'),
              requestKey: randomUUID(),
            }
            const { buildId } = yield* as(upload(input)).pipe(
              Effect.provideService(ContextDatabase, installed),
            )
            expect((yield* current()).formats).toEqual(['txt', 'md'])
            expect((yield* as(upload(input))).created).toBe(false)
            expect(
              (yield* Effect.flip(as(upload({ ...input, requestKey: randomUUID() })))).code,
            ).toBe('UNPROCESSABLE_ENTITY')
            const [space] = yield* db.executeRows<{ workspaceId: string }>(
              sql`SELECT id AS "workspaceId" FROM context_workspaces WHERE is_default`,
            )
            expect(yield* executeContextBuild({ ...space!, buildId })).toEqual({
              status: 'published',
            })
            const view = yield* as(
              ContextEngine.resolve({ version: 1, task: 'lookup', query: '水泵' }),
            )
            const entry = view.entries.find((row) =>
              row.citations.some((c) => c.source?.format === format),
            )
            expect(entry?.text).toContain('42')
            expect(entry?.citations.flatMap((c) => c.source?.regions ?? [])).toContainEqual(
              expect.objectContaining({
                kind: 'cells',
                sheet: format === 'csv' ? 'CSV' : '设备盘点',
                startRow: 2,
              }),
            )
            expect((yield* as(ContextEngine.open({ ref: entry!.citations[0]!.ref }))).text).toEqual(
              entry?.text,
            )
          }
        }),
      ),
    )
  } finally {
    await close()
  }
}, 30000)
