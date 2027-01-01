import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import type { ContextEntry } from '@verluma/contract'

import {
  compileContext,
  features,
  fuseCandidates,
  rankCandidates,
  icuSegment,
  inputSize,
  projectEntry,
  planSearch,
  rankPassages,
  type SearchPlan,
} from './logic.ts'

const request = { task: 'lookup', version: 1, query: '导出😀' } as const
const span = { start_offset: 0, end_offset: 6, start_line: 1, end_line: 1 }
const entry: ContextEntry = projectEntry(
  {
    workspace_id: 'w',
    document_id: 'd',
    revision_id: 'r',
    build_id: 'b',
    attempt: 2,
    ordinal: 0,
    id: 'u',
    anchor: span,
    exceptions: [{ ...span, start_line: 2, end_line: 2, start_offset: 7, end_offset: 13 }],
    heading_path: [],
    exceptions_sha256: '',
    valid_from: null,
    valid_to: null,
    excerpt: '条款',
    extra: ['例外'],
  },
  'ref',
)

it('必须完整容纳问题、条款、例外与两处引用，超出预算不能只保留条款', () => {
  expect(entry.text).toBe('条款\n例外')
  expect(entry.citations.map((c) => c.anchor.startOffset)).toEqual([0, 7])
  const limit = inputSize(request.query, [entry])
  const resolve = (maxInputTokens: number) =>
    compileContext({ ...request, maxInputTokens }, 'run', [entry], false)
  expect(resolve(limit)?.entries).toEqual([entry])
  expect(resolve(limit - 1)?.coverage[0]?.result).toEqual({ status: 'gap', reason: 'budget' })
  expect(resolve(inputSize(request.query, []) - 1)).toBeUndefined()
  expect(compileContext(request, 'run', [], true)?.coverage[0]?.result).toEqual({
    status: 'gap',
    reason: 'unavailable',
  })
})

it('编译始终保序去重，按整个 JSON 的 UTF-8 字节上限重新核算', () => {
  return fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 8 })),
      fc.integer({ min: 40, max: 4000 }),
      (ids, limit) => {
        const candidates = ids.map((id) => ({ ...entry, id: String(id) }))
        const result = compileContext(
          { ...request, maxInputTokens: limit },
          'run',
          candidates,
          false,
        )!
        const ordered = [...new Set(ids.map(String))]
        expect(result.entries.map((e) => e.id)).toEqual(ordered.slice(0, result.entries.length))
        expect(
          Buffer.byteLength(JSON.stringify({ query: request.query, entries: result.entries })),
        ).toBeLessThanOrEqual(limit)
        expect(result.coverage[0]?.result).toEqual(
          result.entries.length
            ? {
                status: 'supported',
                entryIds: result.entries.map((e) => e.id),
              }
            : { status: 'gap', reason: ids.length ? 'budget' : 'noEvidence' },
        )
      },
    ),
  )
})

it('自然语言可联合多个词召回，完整错误码、路径和参数不串号', () => {
  const docs = [
    { title: '凭证归档', content: '回执需要保留五个工作日。ERR_BOX_403 /docs/ticket --mode' },
    { title: '归档操作', content: '保留凭证。ERR_BOX_4030 /docs/tickets --model' },
  ]
  expect(rankPassages(planSearch('归档回执应该保留多久？'), docs)).toContain(docs[0])
  for (const id of ['ERR_BOX_403', '/docs/ticket', '--mode']) {
    expect(rankPassages(planSearch(id + ' 怎么处理？'), docs)).toEqual([docs[0]])
  }
  expect(rankPassages(planSearch('ERR_BOX_401 如何处理？'), docs)).toEqual([])
  const metrics = [
    { title: '仪表盘', content: 'pendingRecordCount 是待办数。' },
    { title: '其他', content: 'pendingRecordCountMax 是最大值。' },
  ]
  expect(rankPassages(planSearch('pendingRecordCount 反映了什么情况？'), metrics)).toEqual([
    metrics[0],
  ])
  expect(planSearch('材料清单'.repeat(1024)).terms.length).toBeLessThanOrEqual(64)
})

it('部分条目超出预算仍显式报告缺口，不把不完整交付当作找齐依据', () => {
  const maxInputTokens = inputSize(request.query, [entry])
  const result = compileContext(
    { ...request, maxInputTokens },
    'run',
    [entry, { ...entry, id: 'v' }],
    false,
  )
  expect(result?.entries).toEqual([entry])
  expect(result?.coverage.at(-1)?.result).toEqual({ status: 'gap', reason: 'budget' })
})

it('切换分词器只影响中文词项，标识符和原文匹配语义保持一致', () => {
  const question = '如何排查 ERR_BOX_403 和 /api/a-b？'
  const fallback: SearchPlan = planSearch(question, icuSegment)
  expect(planSearch(question)).toEqual(fallback)
  const alternate = planSearch(question, () => ['排查'])
  expect(alternate.codes).toEqual(['ERR_BOX_403', '/api/a-b'])
  expect(alternate.codes).toEqual(fallback.codes)
  for (const plan of [fallback, alternate]) {
    const source = { title: '错误排查', content: 'ERR_BOX_403 /api/a-b' }
    expect(features(plan, source).exact).toBe(true)
    expect(features(plan, { ...source, content: source.content.toLowerCase() }).exact).toBe(false)
    expect(features(plan, { ...source, content: source.content + 'c' }).exact).toBe(false)
  }
})

it('分层先覆盖两条完整规则和相邻例外，再按序升级。字节、行号与表格不被截断', () => {
  const input = { ...request, query: '档案借阅' }
  const plan = planSearch(input.query)
  function make(id: string): ContextEntry {
    const text =
      '背景😀'.repeat(180) +
      '\n\n| 档案借阅 | 办理 |\n|---|---|\n| ' +
      id +
      ' | 现场 |\n\n例外情况须审批。\n\n' +
      '附记'.repeat(200)
    const citation = entry.citations[0]!
    return {
      ...entry,
      id,
      text,
      citations: [
        {
          ...citation,
          ref: id,
          anchor: { ...citation.anchor, endOffset: Buffer.byteLength(text), endLine: 9 },
        },
      ],
    }
  }
  const docs = [make('甲'), make('乙')]
  const run = (maxInputTokens: number) =>
    compileContext({ ...input, maxInputTokens }, 'run', docs, false, plan)!
  const small = run(1500)
  expect(small.entries.map((e) => e.id)).toEqual(['甲', '乙'])
  expect(small.coverage.at(-1)?.needId).toBe('remainingText')
  for (const [i, summary] of small.entries.entries()) {
    const span = summary.citations[0]!.anchor
    expect(span).toMatchObject({ startLine: 3, endLine: 7 })
    expect(Buffer.from(docs[i]!.text).subarray(span.startOffset, span.endOffset).toString()).toBe(
      summary.text,
    )
    expect(summary.text).toContain('例外情况须审批')
  }
  const limit = inputSize(input.query, [docs[0]!, small.entries[1]!])
  expect(run(limit).entries).toEqual([docs[0], small.entries[1]])
  expect(run(limit - 1)).toEqual(small)
  expect(run(32768).entries).toEqual(docs)
  expect(run(50).entries).toEqual([])
  const bound = { ...docs[0]!, citations: entry.citations }
  expect(
    compileContext({ ...input, maxInputTokens: 1500 }, 'no-split', [bound], false, plan)?.entries,
  ).toEqual([])
})

it('融合按原始序号对齐、去重，语义召回不能放宽完整标识符', () => {
  const plan = planSearch('ERR_AUTH_403')
  const docs = ['ERR_AUTH_403', 'ERR_AUTH_401', 'ERR_AUTH_403'].map((content) => ({
    title: '手册',
    content,
  }))
  const ranked = rankCandidates(plan, docs)
  const result = fuseCandidates(plan, docs, ranked, [0.3, 0.99, 0.8], 0.5)
  expect(result.map((r) => r.index)).toEqual([2, 0])
  expect(result[0]).toMatchObject({ denseRank: 1, rank: 2, fusionScore: 1 / 61 + 1 / 62 })
  expect(
    fuseCandidates(planSearch('新词'), docs, [], [0.4, 0.6, 0.6], 0.5).map((r) => r.index),
  ).toEqual([1, 2])
})
