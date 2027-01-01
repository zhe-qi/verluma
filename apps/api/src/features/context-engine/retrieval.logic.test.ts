import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import {
  features,
  planRetrieval,
  planSearch,
  rankPassages,
  rankRetrieval,
  rerankWidth,
  reviewRelation,
  planRelated,
  rankRelated,
  locates,
} from './logic.ts'

const passage = (content: string) => ({ title: '', content })

it('数字混排标识符及大小驼峰按完整原文核对，不能用相同前缀或错误大小写替代', () => {
  for (const code of ['AB12', 'API2', 'JobCode', 'pendingCount', '--flush', 'CAT_21', '/jobs/5']) {
    const exact = passage('使用 ' + code + ' 标识')
    const unrelated = [code + '0', code + 'Max', 'x' + code, code.toLowerCase()]
      .filter((other) => other !== code)
      .map((other) => passage('使用 ' + other + ' 标识'))
    const plan = planSearch(code + ' 如何使用？')
    expect(plan.codes).toEqual([code])
    expect(rankPassages(plan, [...unrelated, exact])).toEqual([exact])
  }
})

it('英文问句中的普通复合词和序数允许释义，显式编号、路径、选项和引号仍逐字核验', () => {
  const query = 'What dairy-free dishes did they serve on the 21st?'
  expect(planSearch(query).codes).toEqual([])
  expect(
    rankPassages(planSearch(query), [passage('They served dishes without dairy.')]),
  ).toHaveLength(1)
  expect(planSearch('Which artists/bands were in the U.S. last year?').codes).toEqual([])
  for (const token of [
    'AB-431',
    '/foo/bar',
    'foo/bar/baz',
    '--dry-run',
    'file.txt',
    'CAT_21',
    'v1.2',
    'JobCode',
    'S3',
  ]) {
    expect(planSearch('What happened to ' + token + ' yesterday?').codes).toEqual([token])
  }
  for (const query of [
    'dry-run',
    'What is the flag dry-run?',
    'Where is "dry-run" documented?',
    '查询 dry-run 的用法？',
  ]) {
    expect(planSearch(query).codes).toEqual(['dry-run'])
  }
  expect(planSearch('Where is the path src/lib located?').codes).toEqual(['src/lib'])
})

it('显式多对象比较按需轮转，纯联合检索仍要求标识符共现', () => {
  const docs = [
    ...Array.from({ length: 32 }, () => passage('AB12')),
    passage('AB14'),
    passage('AB16'),
  ]
  const query = '请比较 AB12、AB14 和 AB16 的差异'
  const plan = planRetrieval(query)
  const rows = rankRetrieval(plan, docs)
  expect(plan.needs.map((p) => p.codes)).toEqual([['AB12'], ['AB14'], ['AB16']])
  expect(rows.slice(0, 3).map((r) => r.index)).toEqual([0, 32, 33])
  expect(rankRetrieval(planRetrieval(query, { resilient: false }), docs)).toEqual([])
  expect(rankRetrieval(planRetrieval('AB12 和 AB14 必须共存'), docs)).toEqual([])
  const compound = planRetrieval('仓库接收流程是什么？应急授权如何撤回？')
  expect(compound.needs).toHaveLength(2)
  expect(
    rankRetrieval(compound, [passage('应急授权撤回'), passage('仓库接收流程')]).map((r) => r.index),
  ).toEqual([1, 0])
})

it('本地改写可补足断字和同义表达，保留原问题，不增减标识符或移除否定及数值约束', () => {
  const source = '请问档 案 借 阅？'
  const plan = planRetrieval(source)
  const docs = [passage('档案借阅说明')]
  expect(plan.original.query).toBe(source)
  expect(rankRetrieval(planRetrieval(source, { resilient: false }), docs)).toEqual([])
  expect(rankRetrieval(plan, docs).map((r) => r.item)).toEqual(docs)
  const synonyms = planRetrieval('调阅', { rewrite: () => ['借阅', '借阅', '未执行的改写'] })
  expect(synonyms.rewrites).toHaveLength(1)
  expect(rankRetrieval(synonyms, docs).map((r) => r.item)).toEqual(docs)
  for (const unsafe of [
    'AB12 可以办理 5 次',
    'AB12 不得办理',
    'AB13 不得办理 5 次',
    '不得办理 5 次',
  ]) {
    expect(planRetrieval('AB12 不得办理 5 次', { rewrite: () => [unsafe] }).rewrites).toEqual([])
  }
})

it('词法和向量可单独消融，融合尊重权重及空路，向量不放宽完整编码', () => {
  const plan = planRetrieval('回执归档')
  const docs = [passage('回执归档'), passage('验收单留存')]
  const scores = { minScore: 0.5, vectorScores: [0.1, 0.9] }
  expect(rankRetrieval(plan, docs).map((r) => r.index)).toEqual([0])
  expect(rankRetrieval(plan, docs, { ...scores, lexical: false }).map((r) => r.index)).toEqual([1])
  for (const fusion of ['weighted', 'normalized'] as const) {
    const run = (lexicalWeight: number) =>
      rankRetrieval(plan, docs, { ...scores, fusion, lexicalWeight }).map((r) => r.index)
    expect(run(0.3)).toEqual([1, 0])
    expect(run(0.8)).toEqual([0, 1])
    expect(run(1)).toEqual([0])
    expect(run(0)).toEqual([1])
  }
  expect(rankRetrieval(planRetrieval('AB12'), docs, scores)).toEqual([])
})

it('原问和每个改写的首位证据贡献相同，同一证据只计最佳名次，改写顺序不影响结果', () => {
  const docs = ['调阅', '借阅', '阅览', '借阅、调阅、阅览'].map(passage)
  for (const fusion of ['rrf', 'weighted'] as const) {
    const search = (rewrites: string[]) =>
      rankRetrieval(planRetrieval('借阅', { rewrite: () => rewrites }), docs, {
        fusion,
        lexicalWeight: 0.7,
        vectorScores: [0, 0, 0, 0],
        minScore: 0.5,
      })
    const rows = search(['调阅', '阅览'])
    expect(rows.map((row) => row.rank)).toEqual([1, 1, 1, 2])
    expect(rows.map((row) => row.index)).toEqual([0, 1, 2, 3])
    expect(rows).toEqual(search(['阅览', '调阅']))
    for (const row of rows) {
      const weight = fusion === 'weighted' ? 1.4 : 1
      expect(row.fusionScore).toBeCloseTo(weight / (60 + row.rank!), 12)
    }
  }
})

it('每个改写保留完整前十六名参与融合，不能先按轮转次序截断', () => {
  const docs = Array.from({ length: 32 }, (_, i) => passage(i < 16 ? '借阅' : '调阅'))
  const plan = planRetrieval('借阅', { rewrite: () => ['调阅'] })
  const rows = rankRetrieval(plan, docs, {
    vectorScores: docs.map((_, i) => (i === 31 ? 1 : 0)),
    minScore: 0.5,
  })
  expect(rows).toHaveLength(16)
  expect(rows[0]).toMatchObject({ index: 31, rank: 16, denseRank: 1 })
  expect(rows[0]?.fusionScore).toBeCloseTo(1 / 76 + 1 / 61, 12)
  expect(rankRetrieval(plan, docs, { lexical: false })).toEqual([])
})

it('多次改写、相同正文与多路分数不会重复交付同一序号或强行合并不同来源', () => {
  return fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 1, maxLength: 40 }),
      fc.constantFrom('rrf' as const, 'weighted' as const, 'normalized' as const),
      (scores, fusion) => {
        const docs = scores.map(() => passage('档案借阅。资料调阅。'))
        const plan = planRetrieval('借阅', { rewrite: () => ['调阅', '档案借阅'] })
        const result = rankRetrieval(plan, docs, { vectorScores: scores, minScore: 0, fusion })
        const reversed = planRetrieval('借阅', { rewrite: () => ['档案借阅', '调阅'] })
        expect(
          rankRetrieval(reversed, docs, { vectorScores: scores, minScore: 0, fusion }),
        ).toEqual(result)
        const indices = result.map((r) => r.index)
        expect(new Set(indices).size).toBe(Math.min(16, docs.length))
        expect(indices.length).toBe(Math.min(16, docs.length))
        for (const row of result) {
          expect(row.item).toBe(docs[row.index])
          expect(Number.isFinite(row.fusionScore)).toBe(true)
        }
      },
    ),
  )
})

it('自定义评分器的有限极值不会把归一化分数变成非数', () => {
  const high = Number.MAX_VALUE
  const result = rankRetrieval(planRetrieval('资料'), [passage('甲'), passage('乙')], {
    fusion: 'normalized',
    minScore: -high,
    vectorScores: [high, -high],
  })
  expect(result.map((row) => row.fusionScore)).toEqual([0.5, 0])
})

it('查询原问保留时间、金额和否定，不把日期和小数误作强制同段出现的系统编码', () => {
  const query = '在 2027-01-01 之前，费用 7.50 元能否免审？请核对 ERR_GATE_73'
  const plan = planSearch(query)
  expect(plan.query).toBe(query)
  expect(plan.codes).toEqual(['ERR_GATE_73'])
  expect(plan.terms).toEqual(expect.arrayContaining(['2027-01-01', '7.50']))
  expect(features(plan, passage('ERR_GATE_73 费用核对标准')).exact).toBe(true)
})

it('步骤资料的对象和名称不能分属不同分句，不拼接不同对象或相近编码', () => {
  const required = ['ship_state', '交接状态', '值域', '编码']
  const first = '运输方式沿用值域编码 ship_state'
  const second = '交接状态由后勤登记'
  for (const boundary of ['，', ',', '；', '。', '！', '\n', ';', '？']) {
    expect
      .soft(reviewRelation(required, passage(first + boundary + second)), boundary)
      .toBe('unrelated')
  }
  expect(reviewRelation(required, passage('交接状态使用值域 ship_state，编码须小写。'))).toBe(
    'supports',
  )
  expect(reviewRelation(required, passage('交接状态使用值域 ship_state_old，编码须小写。'))).toBe(
    'unrelated',
  )
  expect(reviewRelation(['active', '状态'], passage('状态 inactive 为停用。'))).toBe('unrelated')
})

it('精确定位金额保留单位和否定方向，标题中的待回答问题不能充当原文', () => {
  const plan = planSearch('费用上限是多少元？')
  for (const value of [
    '费用上限为一万元。',
    '费用上限为十五美元。',
    '费用上限为 15 元起。',
    '费用上限不是15元。',
  ]) {
    expect(locates(plan, { title: plan.query, content: value })).toBe(false)
  }
  expect(locates(plan, passage('费用上限为 15 元。'))).toBe(true)
  expect(locates(planSearch('允许出库'), passage('禁止出库。'))).toBe(false)
  expect(locates(planSearch('允许出库'), passage('不允许出库。'))).toBe(false)
})

it('配套补查由完整对象触发，错误前缀不能入选，明确关联单据可以独立排名', () => {
  return fc.assert(
    fc.property(fc.integer({ min: 1, max: 9999 }), fc.integer({ min: 1, max: 9 }), (n, tail) => {
      const code = 'AM-' + n
      const link = 'IN-' + n
      const topic = planSearch(code + ' 的物品交接与入库')
      const wrong = passage(code + tail + ' 的物品交接与入库，需要签收。')
      expect(planRelated(topic, [wrong])).toBeUndefined()
      const request = planRelated(topic, [passage(code + ' 的物品交接参见单据 ' + link + '。')])
      expect(request?.links.has(link)).toBe(true)
      const correct = passage(link + ' 已签收。')
      expect(rankRelated(request!, [wrong, correct])).toEqual([correct])
    }),
    { numRuns: 60 },
  )
})

it('公告草稿的明确禁令是反例，不能当成支持或与无关禁令拼接', () => {
  const terms = ['公告', '草稿']
  for (const text of ['禁止新增公告草稿。', '不得创建公告草稿。', '公告草稿不允许保存。']) {
    expect.soft(reviewRelation(terms, passage(text)), text).toBe('refutes')
  }
  expect(reviewRelation(terms, passage('保存公告草稿。禁止导出用户。'))).toBe('supports')
  expect(reviewRelation(terms, passage('可以创建公告草稿。不得新增公告草稿。'))).toBe('conflict')
})

it('同一操作的禁令可含执行人、副词与审批条件，肯定句不能覆盖禁令', () => {
  const cases = [
    {
      terms: ['公告', '草稿'],
      permission: '可以保存公告草稿。',
      prohibitions: [
        '不得再保存公告草稿。',
        '不要创建公告草稿。',
        '禁止用户保存公告草稿。',
        '审批未通过，不得继续保存公告草稿。',
      ],
    },
    {
      terms: ['dispatch_mode', '出库方式', '字典类型', '编码'],
      permission: '出库方式的字典类型编码为 dispatch_mode。',
      prohibitions: [
        '出库方式不得再使用 dispatch_mode。',
        '禁止用户将出库方式的字典类型编码设为 dispatch_mode。',
        '未获批的出库方式不得使用 dispatch_mode。',
      ],
    },
  ]
  for (const { terms, permission, prohibitions } of cases) {
    for (const denial of prohibitions) {
      expect.soft(reviewRelation(terms, passage(denial)), denial).toBe('refutes')
      for (const text of [permission + denial, denial + permission]) {
        expect.soft(reviewRelation(terms, passage(text)), text).toBe('conflict')
      }
    }
  }
})

it('操作核对需要创建或保存规范，标题、数量、故障、历史状态或待批意见不能签发依据', () => {
  const terms = ['公告', '草稿']
  for (const content of [
    '公告草稿共 3 条。',
    '公告草稿列表展示异常。',
    '公告草稿已作废。',
    '已创建公告草稿。',
    '公告草稿保存失败。',
    '公告草稿保存申请待审批。',
    '允许保存公告草稿，尚待审批。',
    '允许保存公告草稿，审批未决。',
    '公告需要草稿。',
    '公告草稿不允许导出。',
    '公告草稿列表允许保存筛选条件。',
  ]) {
    expect
      .soft(reviewRelation(terms, { title: '公告草稿保存规范', content }), content)
      .toBe('unrelated')
  }
  for (const text of ['公告草稿保存前请核实受众。', '允许新增公告草稿。', '公告草稿可以保存。']) {
    expect.soft(reviewRelation(terms, passage(text)), text).toBe('supports')
  }
  expect(reviewRelation(terms, { title: '允许新增公告草稿', content: '该提案仍待审批。' })).toBe(
    'unrelated',
  )
})

it('字典编码核验要求明确绑定，字段共现、待批或失效的示例不能充当依据', () => {
  const terms = ['dispatch_mode', '出库方式', '字典类型', '编码']
  for (const text of [
    '出库方式的字典类型编码 dispatch_mode 共显示 3 次。',
    '出库方式的字典类型编码为 dispatch_mode，仍待审批。',
    '出库方式的字典类型编码为 dispatch_mode 已作废。',
    '出库方式的字典类型编码候选包含 dispatch_mode。',
  ]) {
    expect.soft(reviewRelation(terms, passage(text)), text).not.toBe('supports')
  }
  for (const text of [
    '出库方式使用字典类型 dispatch_mode，编码统一小写。',
    '出库方式使用字典类型编码 dispatch_mode。',
  ]) {
    expect.soft(reviewRelation(terms, passage(text)), text).toBe('supports')
  }
})

it('步骤审阅识别同一对象明确反例、改码和分歧，其他对象的日志和禁令不做依据', () => {
  const terms = ['dispatch_mode', '出库方式', '字典类型', '编码']
  const rule = '出库方式的字典类型编码为 dispatch_mode。'
  const denial = '出库方式已不再使用 dispatch_mode。'
  const other = '出库方式的字典类型编码为 outbound_method。'
  expect(reviewRelation(terms, passage(rule))).toBe('supports')
  expect(reviewRelation(terms, passage(denial))).toBe('refutes')
  expect(reviewRelation(terms, passage(other))).toBe('refutes')
  expect(reviewRelation(terms, passage(rule + denial))).toBe('conflict')
  expect(reviewRelation(terms, passage(rule + other))).toBe('conflict')
  expect(reviewRelation(terms, passage(rule + '用户禁止修改入库方式。'))).toBe('supports')
  expect(
    reviewRelation(
      terms,
      passage('日志 dispatch_mode 报警。出库方式更新丢失。字典类型编码另见手册。'),
    ),
  ).toBe('unrelated')
  expect(
    reviewRelation(terms, { title: '出库方式', content: '字典类型编码为 dispatch_mode。' }),
  ).toBe('unrelated')
  expect(reviewRelation(terms, passage('出库方式的字典类型编码是 dispatch_mode 吗？'))).toBe(
    'unrelated',
  )
  expect(reviewRelation(terms, passage('出库方式的字典类型编码字段长度不超过 30 个字符。'))).toBe(
    'unrelated',
  )
})

it('字典编码核对不截取同名后缀，不把查询日志当成业务规范', () => {
  const terms = ['dispatch_mode', '出库方式', '字典类型', '编码']
  for (const text of [
    '退货出库方式的字典类型编码为 dispatch_mode。',
    '出库方式分类的字典类型编码为 dispatch_mode。',
    '日志收到字段 dispatch_mode 并显示出库方式。字典类型编码另见手册。',
    '出库方式的字典类型编码查询报错 dispatch_mode 未命中。',
  ]) {
    expect(reviewRelation(terms, passage(text))).toBe('unrelated')
  }
  for (const text of [
    '出库方式的字典类型编码为 dispatch_mode。',
    '请按“出库方式”设置字典类型编码为 dispatch_mode。',
    '字典类型“出库方式”（编码 dispatch_mode）。',
  ]) {
    expect(reviewRelation(terms, passage(text))).toBe('supports')
  }
})

it('精排按同路分差调节宽度，多方面、组件容量和实际条数共同约束', () => {
  const rows = Array.from({ length: 20 }, () => ({ score: 1 }))
  expect(rerankWidth(1, rows, 64)).toBe(12)
  rows[0]!.score = 1.5
  expect(rerankWidth(1, rows, 64)).toBe(8)
  rows[0]!.score = 2
  expect(rerankWidth(1, rows, 64)).toBe(4)
  // RRF 双路第一名的贡献天然接近单路的两倍，不能把这个差值解释为高置信度。
  const fused = rows.map((_, i) => ({ fusionScore: i ? 1 / (61 + i) : 2 / 61 }))
  expect(rerankWidth(1, fused, 64)).toBe(8)
  expect(rerankWidth(2, rows, 64)).toBe(16)
  expect(rerankWidth(2, rows, 3)).toBe(3)
  expect(rerankWidth(1, rows.slice(0, 1), 64)).toBe(1)
  expect(
    rerankWidth(
      1,
      rows.map((r) => ({ ...r, fusionScore: 0.2 })),
      64,
    ),
  ).toBe(12)
})

it('关联补查保留原有的标题线索，普通查询零命中时单个短词不足以启动补救', () => {
  const query = planSearch('仓库')
  const rows = [{ title: '仓库', content: '调度流程。' }]
  expect(rankRelated(planRelated(query, [])!, rows)).toEqual(rows)
  expect(rankRelated(planRelated(query, [], true)!, rows)).toEqual([])
  const pair = planSearch('AA-21 BB-35')
  const exact = passage('AA-21 BB-35')
  const other = passage('AA-210 BB-35')
  const linked = planRelated(pair, [exact])!
  expect(rankRelated(linked, [exact, other, passage('AA-21 BB-35 AA-210')])).toEqual([exact])
  const matrix = passage('AA-21 甲区\nBB-35 乙区\nAA-210 丙区')
  expect(rankRelated(linked, [matrix, other])).toEqual([matrix])
  expect(planRelated(pair, [], true)).toBeUndefined()
})

it('多对象候选挤满时识别同条款异议，保留原有对象和同段并存的两种说法', () => {
  const plan = planRetrieval('分别比较 AB-31 和 AB-35 的差异')
  const first = passage('AB-31 允许导出。')
  const mixed = passage('AB-31 禁止导出。AB-31 允许导出。')
  const other = passage('AB-35 允许导出。')
  const docs = [
    ...Array.from({ length: 22 }, () => first),
    other,
    mixed,
    passage('AB-310 禁止导出。'),
  ]
  const result = rankRetrieval(plan, docs, { protect: true }).map((r) => r.item)
  expect(result).toHaveLength(16)
  expect(result).toContain(mixed)
  expect(result).toContain(other)
  expect(result).not.toContain(docs.at(-1))
})
