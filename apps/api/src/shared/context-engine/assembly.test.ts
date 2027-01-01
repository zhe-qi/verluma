import { expect, it } from 'vitest'

import type { ContextAssessmentInput, ContextEvidence } from '@verluma/contract'

import { assembleAssessment, links, type EvidenceOption, type AssemblyPolicy } from './assembly.ts'

const frame = {
  subject: 'employee',
  generation: 'now',
  validAt: '2026-06-01T00:00:00Z',
  knownAt: '2026-06-01T00:00:00Z',
}
function option(
  ref: string,
  text: string,
  extra: Partial<ContextEvidence> = {},
  matched = true,
): EvidenceOption {
  return {
    item: {
      ref,
      documentKey: ref,
      revision: 'v1',
      source: 'document',
      title: '手册',
      text,
      precision: 'exact',
      reviewRequired: false,
      locations: [{ kind: 'text', label: '第一段' }],
      ...extra,
    },
    matches: matched ? [0] : [],
    literal: matched ? [0] : [],
    follows: links(text),
  }
}
function deliver(
  options: EvidenceOption[],
  task: ContextAssessmentInput['task'] = 'lookup',
  policy?: AssemblyPolicy,
) {
  const total = options.length
  return assembleAssessment(
    { task, query: '导出', version: 2 },
    frame,
    {
      runId: 'test',
      aspects: ['导出'],
      candidates: total,
      fallback: false,
      trace: [{ reason: 'query', candidates: total, added: total, elapsedMs: 1 }],
      gaps: [],
      inventory:
        task === 'summary' ? { visible: total, processed: total, complete: true } : undefined,
    },
    options,
    policy,
  )
}
it('保留相反的短条款、数字与同一对象属性，逐项和全量使用同一套复核规则', () => {
  for (const [a, b] of [
    ['允许导出。', '禁止导出。'],
    ['员工导出可以申请。', '员工导出不可以申请。'],
    ['档案保存期限为 10 个工作日。', '档案保存期限为 20 个工作日。'],
    ['仓库 WS-9 登记位置为北门，状态为启用。', '仓库 WS-9 登记位置为南门，状态为启用。'],
  ] as const) {
    for (const task of ['lookup', 'summary'] as const) {
      const packet = deliver([option('a', a), option('b', b)], task)
      expect(packet).toMatchObject({ blocked: true, status: 'conflict' })
      expect(packet.decisions[0]?.evidenceIds).toHaveLength(2)
      expect(packet.extracts).toHaveLength(2)
    }
  }
  for (const [a, b] of [
    ['不得导出。', '不可以导出。'],
    ['允许导出。', '可以导出。'],
    ['北门允许导出', '南门禁止导出'],
  ] as const) {
    expect(deliver([option('a', a), option('b', b)]).status).not.toBe('conflict')
  }
  expect(deliver([option('a', '不得不导出。')]).blocked).toBe(true)
})
it('同名不代表适用，同名多修订待核对，明确引用还须校验关联条款', () => {
  const obligation = option('a', '报销条件详见《审批细则》。')
  const relevant = option('b', '报销须两人签字。', { title: '审批细则' })
  const unrelated = option('c', '印章由专人保管。', { title: '审批细则' }, false)
  expect(deliver([obligation, unrelated]).gaps).toContain('missingReference')
  expect(deliver([obligation, relevant]).status).toBe('evidence')
  expect(deliver([obligation, relevant, unrelated]).gaps).toContain('ambiguous')
  expect(
    deliver([
      obligation,
      relevant,
      option('d', '报销须三人签字。', { title: '审批细则', revision: 'v2' }),
    ]).blocked,
  ).toBe(true)
})
it('只有相关段落的定位和整库汇总不能变成确认事实，可靠摘录仍可交付', () => {
  const candidate = option('r1', '导出后的文件路径见设置。')
  candidate.literal = []
  for (const task of ['lookup', 'summary'] as const) {
    const packet = deliver([candidate], task)
    expect(packet).toMatchObject({
      blocked: true,
      status: 'partial',
      next: 'clarify',
      decisions: [
        { needId: 'locate-1', state: 'partial' },
        ...(task === 'summary' ? [{ needId: 'inventory', state: 'supported' }] : []),
      ],
      extracts: [{ quote: candidate.item.text }],
    })
    expect(packet.gaps).toContain('partialScope')
  }
})
it('不能用已见的报修规定确认一次故障的根因', () => {
  const rule = option('a', '设备发热须登记处理。')
  rule.literal = []
  expect(deliver([rule], 'diagnose')).toMatchObject({ status: 'partial', blocked: true })
})
it('异常排序、异常分词器和伪造顺序均回退到可计量的本地结果', () => {
  const hit = option('a', '允许导出。')
  for (const policy of [
    { countTokens: () => NaN },
    { countTokens: () => 0 },
    { order: () => [123] },
    {
      order: () => {
        throw new Error('失败')
      },
    },
  ]) {
    const result = deliver([hit], 'lookup', policy)
    expect(result).toMatchObject({
      status: 'evidence',
      meter: { fallback: true, tokenizer: 'upperBound' },
    })
    expect(result.meter.bytes).toBeGreaterThan(0)
    expect(result.meter.inputTokens).toBe(result.meter.bytes)
  }
})

function limited(options: EvidenceOption[], maxBytes: number, policy?: AssemblyPolicy) {
  return assembleAssessment(
    { version: 2, task: 'lookup', query: '导出', aspects: ['归档'], budget: { maxBytes } },
    frame,
    {
      runId: 'test',
      aspects: ['导出', '归档'],
      candidates: options.length,
      fallback: false,
      trace: [{ reason: 'query', candidates: options.length, added: options.length, elapsedMs: 1 }],
      gaps: [],
    },
    options,
    policy,
  )
}

it('有限预算先覆盖各项定位，放不下的长证据不占名额，也不压低相似候选', () => {
  const long = option('long', '导出说明。' + '甲'.repeat(70))
  const short = option('short', '导出说明。')
  const archive = { ...option('archive', '归档说明。'), matches: [1], literal: [1] }
  const packet = limited([long, short, archive], 400)
  expect(packet.evidence.map((e) => e.item.ref).toSorted()).toEqual(['archive', 'short'])
  expect(packet.decisions.map((d) => d.state)).toEqual(['supported', 'supported'])
  expect(packet.meter.bytes).toBeLessThanOrEqual(400)
  expect(packet.gaps).toEqual(['budget'])
})

it('多样性按已选正文的最大相似度降权，保留不同来源，排序稳定', () => {
  const a = option('a', '导出历史记录后，请在控制台下载文件并保存备份。')
  const b = option('b', '导出历史记录后，请在控制台下载文件并保存备份！')
  const c = option('c', '导出任务可在审计中心追踪。')
  expect(deliver([a, b, c]).evidence.map((e) => e.item.ref)).toEqual(['a', 'c', 'b'])
  expect(deliver([a, b, c], 'summary').evidence.map((e) => e.item.ref)).toEqual(['a', 'b', 'c'])
})

it('只有数值不同的两份原文不互相降权，完全相同的副本仍排在补充材料之后', () => {
  const receipt = (ref: string, value: string, code = 'SG-26') =>
    option(ref, '导出送货联 ' + code + ' 的罗纹带清点数量为 ' + value + ' 卷，需复读原件。')
  const other = option('other', '导出任务可在审计中心追踪。')
  for (const [a, b] of [
    ['18', '78'],
    ['-1.25', '1.25'],
  ] as const) {
    const packet = deliver([receipt('a', a), receipt('b', b), receipt('copy', a), other])
    expect(packet.evidence.map((e) => e.item.ref)).toEqual(['a', 'b', 'other', 'copy'])
    expect(packet.gaps).not.toContain('conflict')
  }
  const next = receipt('next', '18', 'SG-27')
  expect(deliver([receipt('a', '18'), next, other]).evidence.map((e) => e.item.ref)).toEqual([
    'a',
    'other',
    'next',
  ])
})

it('同一主张有多份副本时保留正反双方，外部顺序不能挤掉反例，单边超预算不单独摘录', () => {
  const copies = ['a', 'b', 'c'].map((id) => option(id, '允许导出。'))
  const negative = option('d', '禁止导出。')
  const ordered = { order: () => [0, 1, 2, 3] }
  for (const policy of [undefined, ordered]) {
    const pair = limited([...copies, negative], 250, policy)
    expect(pair.status).toBe('conflict')
    expect(pair.extracts.map((e) => e.quote).toSorted()).toEqual(
      ['允许导出。', '禁止导出。'].toSorted(),
    )
    const single = limited([...copies, negative], 190, policy)
    expect(single).toMatchObject({ blocked: true, status: 'conflict', extracts: [], evidence: [] })
    expect(single.gaps).toContain('budget')
  }
})

it('按完整交付串计量，检索已用额度和三项预留各扣一次，差一个令牌也不截断', () => {
  const options = [option('a', '导出说明。')]
  const run = (spent: number) =>
    assembleAssessment(
      {
        version: 2,
        task: 'lookup',
        query: '导出',
        budget: { maxTokens: 170, historyTokens: 30, toolTokens: 40, outputTokens: 50 },
      },
      frame,
      {
        runId: 'test',
        aspects: ['导出'],
        candidates: 1,
        fallback: false,
        retrievalTokens: spent,
        gaps: [],
        trace: [{ reason: 'query', candidates: 1, added: 1, elapsedMs: 1 }],
      },
      options,
      { countTokens: (text) => (JSON.parse(text).evidence.length ? 40 : 10) },
    )
  expect(run(10)).toMatchObject({
    status: 'evidence',
    meter: { inputTokens: 40, reservedTokens: 120, tokenizer: 'model' },
  })
  expect(run(11)).toMatchObject({ blocked: true, evidence: [], gaps: ['budget'] })
})
