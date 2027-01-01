import { hash } from 'node:crypto'

import * as fc from 'fast-check'
import { expect, it } from 'vitest'

import { csvMap } from '#testing/context-engine/csv-fixture'
import type { ContextSourceMap } from '@verluma/contract'

import {
  fileBuild,
  fileSections,
  lineCount,
  reviewFileStructure,
  upgradeFileSpec,
} from './chunking.ts'
import { parseContextFile } from './parse.ts'

function source(body: string): ContextSourceMap {
  return {
    version: 1,
    parserVersion: 'utf8-v1',
    format: 'md',
    reviewRequired: false,
    regions: [{ kind: 'text', firstLine: 1, lastLine: lineCount(body) }],
  }
}

it('构建指纹覆盖标题、原件、解析版本和定位，不受 JSONB 键顺序影响', () => {
  const body = '甲乙\n'
  const digest = hash('sha256', body)
  const map = source(body)
  const plan = fileBuild('制度', body, map, digest)
  expect(plan).toMatchObject({
    parserVersion: 'utf8-v1',
    splitterVersion: 'structure-v4',
    parseSha256: digest,
  })
  expect(
    fileBuild(
      '制度',
      body,
      { ...map, regions: [{ lastLine: 1, firstLine: 1, kind: 'text' }] },
      digest,
    ),
  ).toEqual(plan)
  for (const other of [
    fileBuild('说明', body, map, digest),
    fileBuild('制度', body, { ...map, reviewRequired: true }, digest),
    fileBuild('制度', body, { ...map, parserVersion: 'other' }, digest),
    fileBuild('制度', body, map, hash('sha256', '原件')),
  ]) {
    expect(other.configSha256).not.toBe(plan.configSha256)
  }
  expect(() => fileBuild('制度', body, map, '无效')).toThrow('原件摘要无效')
  expect(() => fileBuild('制度', '正文\n换行', map, digest)).toThrow('文件正文与原件定位不一致')
})

it('旧修订只凭已存指纹升级，与重新核验原件、正文和定位的结果一致', () => {
  const body = '甲乙\n'
  const original = {
    parserVersion: 'utf8-v1',
    splitterVersion: 'structure-v1',
    configSha256: '62c9b7ba99649ef9563818a37261f34052ac752181d80799c2b3a8927a954da1',
  }
  const previous = {
    parserVersion: original.parserVersion,
    splitterVersion: 'structure-v2',
    configSha256: 'c6e1bf92853b7eddfeeecbb9a148317eb19dc4b5e594452c51675e94a57adaa3',
  }
  const saved = { ...original, revisionId: '旧修订' }
  const current = upgradeFileSpec(saved)
  expect(current).toEqual({
    parserVersion: original.parserVersion,
    splitterVersion: 'structure-v4',
    configSha256: 'c37dbfd0a8e39d123d4156a35591a947e5c70e998e14c2c67006991d6aaba83d',
  })
  const queued = fileBuild('制度', body, source(body), hash('sha256', body), 'structure-v3')
  expect(queued.configSha256).toBe(
    'c5aaec7d38e5f449df20cff7d5030c377840687397977125c907990a8cd08341',
  )
  expect(upgradeFileSpec(queued)).toEqual(current)
  expect(upgradeFileSpec(previous)).toEqual(current)
  expect(fileBuild('制度', body, source(body), hash('sha256', body))).toMatchObject(current)
  for (const spec of [
    current,
    ...['document-v1', 'section-v1', 'unknown'].map((splitterVersion) => ({
      ...original,
      parserVersion: 'text-v1',
      splitterVersion,
    })),
  ]) {
    expect(upgradeFileSpec(spec)).toEqual(spec)
  }
  for (const parserVersion of ['local-pdf-v1', 'local-docx-v1', 'local-pdf-v2', 'local-docx-v2']) {
    expect(upgradeFileSpec({ ...original, parserVersion }).parserVersion).toBe(parserVersion)
  }
})

it.each(['pdf', 'docx'] as const)('旧版 %s 解析器交回的原文无论切分版本都要复核', (format) => {
  for (const version of [1, 2, 3]) {
    const map: ContextSourceMap = {
      version: 1,
      format,
      parserVersion: 'local-' + format + '-v' + version,
      reviewRequired: false,
      regions: [
        format === 'docx'
          ? { kind: 'paragraph', paragraph: 1, firstLine: 1, lastLine: 1 }
          : {
              kind: 'page',
              page: 1,
              method: 'native',
              box: [0, 0, 1, 1],
              firstLine: 1,
              lastLine: 1,
            },
      ],
    }
    expect
      .soft(reviewFileStructure('一条记录', map))
      .toEqual({ ...map, reviewRequired: version < 3 })
    expect(map.reviewRequired).toBe(false)
    expect(reviewFileStructure('一条记录', { ...map, reviewRequired: true }).reviewRequired).toBe(
      true,
    )
  }
})

function excerpts(body: string, locator: string, map = source(body)) {
  const parts = fileSections('手册', body, map)
  expect(parts.map((p) => p.chunk.content).join('')).toBe(body)
  const hits = parts.filter((p) => p.chunk.content.includes(locator))
  expect(hits).toHaveLength(1)
  const { unit } = hits[0]!
  const raw = Buffer.from(body)
  return [unit.anchor, ...unit.exceptions]
    .map((s) => raw.toString('utf8', s.start_offset, s.end_offset))
    .join('\n')
}

it.each([1536, 4608])('父子块 %i 字节边界及两侧不截断编号、路径、参数或错误码', (size) => {
  for (const [prefix, suffix] of [
    ['ORDER-001', '-2'],
    ['/api/v2/docs', '/download'],
    ['--file-id', '-prefix'],
    ['ERR_BOX_403', '0'],
    ['cfg.cache:v1', '.mode'],
    ['pendingRecordCount', 'Max'],
    ['C:/files/test', '.md'],
    ['--flag_a:b', '-2'],
  ] as const) {
    // 让目标字节落在标识符中每个位置，也检查两端外侧，两个块长合计 300 个位置。
    for (let before = -1; before <= prefix.length + suffix.length + 1; before++) {
      const length = size - before
      const body =
        '甲'.repeat(Math.floor(length / 3)) + ','.repeat(length % 3) + prefix + suffix + '有记录'
      const parts = fileSections('手册', body, { ...source(body), format: 'txt' })
      expect(parts.some(({ chunk }) => chunk.content.endsWith(prefix))).toBe(false)
      expect(parts.filter(({ chunk }) => chunk.content.includes(prefix + suffix))).toHaveLength(1)
      expect(excerpts(body, prefix + suffix)).toContain(prefix + suffix)
    }
  }
})

it('超长连续标识符也保留两端，不能把中间的编号暴露成独立命中', () => {
  const token = '--path/' + 'A'.repeat(4608 * 2) + '/ORDER-001-2'
  const body = '引言\n' + token + '结束\n普通说明'
  expect(excerpts(body, token)).toContain(token)
})

it('超出检查页大小的连续编号不会拆出伪编号，也不会把下一行并入超长父证据', () => {
  const token = 'A'.repeat(512 * 1024)
  const body = token + '\r\n尾部 ID-A001'
  const parts = fileSections('说明', body, source(body))
  expect(parts.map((p) => p.chunk.content).join('')).toBe(body)
  expect(parts[0]!.chunk.content.startsWith(token)).toBe(true)
  expect(parts[1]!.chunk.content.trim()).toBe('尾部 ID-A001')
  expect(excerpts(body, 'ID-A001').trim()).toBe('尾部 ID-A001')
})

it.each([1536, 4608])('目标 %i 字节落在语句任一位置时，证据始终含完整否定、比较与金额', (size) => {
  for (const sentence of [
    '不允许 ID-A001 报销。',
    '不 允许 ID-A001 报销。',
    '不得在 ID-A001 中收取服务费。',
    'ID-A001 报销金额不超过 1,500.25 元。',
    'ID-A001 单价应 ≥ -300.50 元（含税）。',
    'ID-A001 费用为 500 元以上时另报审批。',
    '除经事前复核，外包人员一律不得申请 ID-A001。',
  ]) {
    for (let offset = 0; offset <= Buffer.byteLength(sentence); offset++) {
      const length = size - offset
      const prefix = '甲'.repeat(Math.floor(length / 3)) + ','.repeat(length % 3)
      const body = prefix + sentence + '其他说明。'.repeat(120)
      const quote = excerpts(body, 'ID-A001')
      expect(quote).toContain(sentence)
    }
  }
})

it('超长单句保留在一个父证据内，前后独立句和同一行的普通长文仍可分别命中', () => {
  const first = '开头 ID-A001 已登记。'
  const middle = '申请前要核对' + '范围 '.repeat(12_000) + '且不允许 ID-B002 报销。'
  const last = '允许 ID-C003 报销。'
  const body = first + middle + last
  expect(excerpts(body, 'ID-A001')).toBe(first)
  expect(excerpts(body, 'ID-B002')).toBe(middle)
  expect(excerpts(body, 'ID-C003')).toBe(last)
  const prose = '按年度核对单据。'.repeat(10_000) + last
  const quote = excerpts(prose, 'ID-C003')
  expect(quote).toContain(last)
  expect(Buffer.byteLength(quote)).toBeLessThanOrEqual(4608)
})

it('超长句的句号和行尾保持在同一条记录，后续证据不会从半个换行符开始', () => {
  const first = '甲'.repeat(1600) + '不允许 ID-A001 报销。\r\n'
  const second = '允许 ID-B002 报销。'
  expect(excerpts(first + second, 'ID-A001')).toBe(first)
  expect(excerpts(first + second, 'ID-B002')).toBe(second)
})

it.each(['\n', '\r\n  '])('普通换行 %j 不能切走否定或金额后缀', (gap) => {
  const head = '甲'.repeat(1535)
  for (const sentence of [
    '不' + gap + '允许 ID-A001 报销。',
    'ID-A001 上限为 500 元' + gap + '的说法有误。',
  ]) {
    expect(excerpts(head + sentence, 'ID-A001')).toContain(sentence)
  }
})

it('例外下的普通子标题、孙标题和同级例外随主条款复读，到下一同级条款为止', () => {
  const body = [
    '# 报销',
    '旅费 ID-A001 可以直接报销。',
    '甲'.repeat(3500),
    '## 例外',
    '### 跨区出差',
    '禁止直接报销。',
    '#### 境外',
    '先经财务复核。',
    '### 当日往返',
    '须附行程单。',
    '## 但书',
    '须留发票。',
    '## 其他',
    'ID-B002 沿用旧标准。',
  ].join('\n')
  const first = excerpts(body, 'ID-A001')
  expect(first).toContain('### 跨区出差\n禁止直接报销。\n#### 境外\n先经财务复核。')
  expect(first).toContain('须附行程单。\n## 但书\n须留发票。')
  expect(first).not.toContain('ID-B002')
  expect(excerpts(body, 'ID-B002')).not.toMatch(/跨区|财务|行程单|发票/u)
})

it('上一级例外覆盖所属条款的全部子节，同级例外仅覆盖紧邻子节', () => {
  const body = [
    '# 制度',
    '## 报销标准',
    '### 住宿',
    'ID-A001 可以报销。',
    '### 出行',
    'ID-B002 可以报销。',
    '### 例外',
    '机票限经济舱。',
    '## 例外',
    '### 跨区',
    '须先经财务审核。',
    '## 其他',
    'ID-C003 另计。',
  ].join('\n')
  expect(excerpts(body, 'ID-A001')).toContain('### 跨区\n须先经财务审核。')
  expect(excerpts(body, 'ID-A001')).not.toContain('机票')
  expect(excerpts(body, 'ID-B002')).toContain('机票限经济舱。\n## 例外\n### 跨区\n须先经财务审核。')
  expect(excerpts(body, 'ID-C003')).not.toMatch(/机票|跨区|财务/u)
})

it.each(['适用范围：', '**适用范围**：', '## 适用范围'])(
  '子节完整继承 %s 后的多行限制，下一章不继承',
  (declaration) => {
    const body = [
      '# 制度',
      declaration,
      '',
      '- 仅限研发部',
      '- 不含实习生',
      '  以及外包人员',
      '',
      '1. 需本月在岗',
      '2. 须完成培训',
      '## 标准',
      '### 报销',
      '差旅费 ID-A001 可以直接报销。',
      '## 奖励',
      'ID-A002 可以申请。',
      '# 其他制度',
      'ID-B002 另行处理。',
    ].join('\n')
    for (const id of ['ID-A001', 'ID-A002']) {
      const quote = excerpts(body, id)
      expect(quote).toContain(declaration)
      expect(quote).toContain('- 仅限研发部\n- 不含实习生\n  以及外包人员')
      expect(quote).toContain('1. 需本月在岗\n2. 须完成培训')
    }
    expect(excerpts(body, 'ID-B002')).not.toMatch(/研发部|实习生|外包|在岗|培训/u)
  },
)

it.each(['## 适用范围\n仅限研发部', '适用范围：研发部'])(
  '范围声明 %s 紧跟的例外也随范围继承，到下一章为止',
  (declaration) => {
    const body = [
      '# 制度',
      declaration,
      '## 例外',
      '### 派遣人员',
      '实习生除外。',
      '## 标准',
      'ID-A001 正文',
      '# 其他',
      'ID-B002 正文',
    ].join('\n')
    expect(excerpts(body, 'ID-A001')).toContain(
      declaration + '\n## 例外\n### 派遣人员\n实习生除外。',
    )
    expect(excerpts(body, 'ID-B002')).not.toMatch(/研发部|派遣|实习生/u)
  },
)

it('只有一行范围标题也算本章内容，不并入下一章', () => {
  const body = '# 制度\n## 适用范围：研发部\n# 新章\nID-A001 正文'
  expect(excerpts(body, 'ID-A001')).not.toContain('研发部')
})

it.each([
  '- **适用范围**：\n  - 仅限研发部\n  - 不含实习生',
  '1. **适用范围：**\n   1. 研发一组\n   2. 研发二组',
  '+ 适用范围：研发部\n  * 外包人员除外\n    以及短期访客',
  '* 适用范围：仅限研发部，不含实习生。',
  '- **适用范围**：研发部\n- 不含实习生\n- 仅限已转正员工',
  '  - **适用范围**：研发部\n\t- 临时人员须另行审批',
  '适用范围：研发部\n  - 研发一组\n  - 研发二组',
  '适用范围：研发部\n- 不含实习生\n- 仅限已转正员工',
  '适用范围：研发部\n例外：\n- 实习生\n- 临时访客',
  '适用范围：研发部\n\n不含实习生。',
  '## **适用范围** ##\n研发部\n不含实习生',
  '## **一、适用范围：**\n- 仅限研发部\n- 不含实习生',
  '## 一、**适用范围：**\n- 仅限研发部\n- 不含实习生',
])('范围标签和从属项按原文继承，跨出所属章节即结束 %s', (scope) => {
  const body = [
    '# 制度',
    scope,
    '## 标准',
    '差旅费 ID-A001 可以直接报销。',
    '## 奖励',
    'ID-A002 可以申请。',
    '# 其他制度',
    'ID-B002 另行处理。',
  ].join('\n')
  expect(excerpts(body, 'ID-A001')).toContain(scope)
  expect(excerpts(body, 'ID-A002')).toContain(scope)
  expect(excerpts(body, 'ID-B002')).not.toMatch(/研发|实习生|访客/u)
})

it('范围列表在同级普通项前结束，缩进的续行仍只属于原声明', () => {
  const scope = '  - **适用范围**：\n    - 研发部\n      不含实习生'
  const body = '# 制度\n' + scope + '\n  - 目录说明\n    参阅附录\n## 标准\nID-A001 正文'
  const quote = excerpts(body, 'ID-A001')
  expect(quote).toContain(scope)
  expect(quote).not.toMatch(/目录说明|参阅附录/u)
})

it('Word 的连续普通段落是范围续文，不能跨过新章、表格或题注继承无关内容', () => {
  const body =
    '制度\n适用范围：研发部\n不含实习生\n须经负责人确认\n表一\n设备清单\n标准\nID-A001 正文\n新章\nID-B002 其他'
  const map: ContextSourceMap = {
    ...source(body),
    format: 'docx',
    parserVersion: 'local-docx-v3',
    regions: body.split('\n').map((_, i) => ({
      kind: 'paragraph',
      paragraph: i + 1,
      firstLine: i + 1,
      lastLine: i + 1,
      ...(i === 0 || i === 6 || i === 8
        ? { role: 'heading', depth: i === 6 ? 2 : 1 }
        : { role: i === 4 ? 'caption' : i === 5 ? 'table' : 'paragraph' }),
    })),
  }
  const quote = excerpts(body, 'ID-A001', map)
  expect(quote).toContain('适用范围：研发部\n不含实习生\n须经负责人确认')
  expect(quote).not.toMatch(/设备清单|表一/u)
  expect(excerpts(body, 'ID-B002', map)).not.toMatch(/研发部|负责人/u)
})

it('列表内的无缩进续行和下方分隔线不截断适用范围，也不把列表末项当成标题', () => {
  const body = [
    '# 制度',
    '适用范围：',
    '- 仅限研发部',
    '且不含实习生',
    '- 入职已满六个月',
    '---',
    '## 标准',
    'ID-A001 正文',
    '## 奖励',
    'ID-A002 正文',
    '# 结束',
    'ID-B002 其他',
  ].join('\n')
  for (const id of ['ID-A001', 'ID-A002']) {
    expect(excerpts(body, id)).toContain('- 仅限研发部\n且不含实习生\n- 入职已满六个月')
  }
  expect(excerpts(body, 'ID-B002')).not.toContain('研发部')
})

it.each(['适用范围：研发部', '## 适用范围：研发部', '## 一、适用范围：研发部'])(
  '带正文的范围声明 %s 和相邻续行由子节继承',
  (declaration) => {
    const body = [
      '# 制度',
      declaration,
      '不含试用期员工',
      '## 标准',
      'ID-A001 可以报销。',
      '# 新章',
      'ID-B002 另计。',
    ].join('\n')
    expect(excerpts(body, 'ID-A001')).toContain(declaration + '\n不含试用期员工')
    expect(excerpts(body, 'ID-B002')).not.toMatch(/研发部|试用期/u)
  },
)

it('独立例外标签后的限制列表随主条款交付，正文完整的行内例外无需额外复核', async () => {
  const body = [
    '# 制度',
    'ID-A001 可以报销。',
    '甲'.repeat(3600),
    '**例外：**',
    '- 跨区交通费',
    '  须先审核',
    '- 国际航班',
    '  只报经济舱。',
    '## 新条款',
    'ID-B002 另计。',
    '### 例外：节假日一律不报销。',
  ].join('\n')
  const parsed = await parseContextFile('md', Buffer.from(body), new AbortController().signal)
  expect(excerpts(body, 'ID-A001', parsed.sourceMap)).toContain(
    '- 跨区交通费\n  须先审核\n- 国际航班\n  只报经济舱。',
  )
  expect(excerpts(body, 'ID-B002', parsed.sourceMap)).not.toContain('跨区交通费')
  expect(parsed.sourceMap.reviewRequired).toBe(false)
})

it.each([
  '# 制度\n适用范围：\n## 标准\nID-A001 正文',
  '# 制度\n- **适用范围**：\n## 标准\nID-A001 正文',
  '# 制度\n1. 适用范围：\n2. 普通目录项\n## 标准\nID-A001 正文',
  '# 制度\n适用范围：研发部\n生效日期：\n## 标准\nID-A001 正文',
  '# 制度\n适用范围：\n生效日期：2027 年\n## 标准\nID-A001 正文',
  '# 制度\n适用范围：研发部\n例外：\n## 标准\nID-A001 正文',
  '# 制度\nID-A001 正文\n## 例外\n## 标准二\nID-A002 正文',
  '# 制度\nID-A001 正文\n## 例外\n### 跨区出差\n',
  '# 制度\nID-A001 正文\n## 例外\n## 例外：节假日另议。',
])('范围或例外没有正文时整件标记复核，旧的无标记映射不能重建为可信依据 %s', async (body) => {
  const parsed = await parseContextFile('md', Buffer.from(body), new AbortController().signal)
  expect(parsed.sourceMap.reviewRequired).toBe(true)
  expect(excerpts(body, 'ID-A001', parsed.sourceMap)).toContain('ID-A001')
  expect(() => fileSections('手册', body, source(body))).toThrow('复核')
})

it.each([
  '适用范围：研发部\n',
  '适用范围：研发部',
  '- **适用范围**：研发部',
  '适用范围：研发部\n  - 试点一组',
])('已写全的范围与相邻普通清单分开，范围仍跟随目标条目 %s', (declaration) => {
  const items = Array.from({ length: 33 }, (_, i) => '* 资料项 ' + i + '\n' + '甲'.repeat(1530))
  const body = ['# 制度', declaration, ...items, 'ID-A001 正文'].join('\n')
  const excerpt = excerpts(body, 'ID-A001')
  expect(excerpt).toContain(declaration.trim())
  expect(Buffer.byteLength(excerpt)).toBeLessThan(5000)
})

it('声明和普通列表等宽缩进时按同级处理，不能把后续清单绑定为范围正文', () => {
  const body = [
    '# 制度',
    '  适用范围：研发部',
    '  - 资料目录',
    '  - 流程清单',
    '## 标准',
    'ID-A001 正文',
  ].join('\n')
  const quote = excerpts(body, 'ID-A001')
  expect(quote).toContain('适用范围：研发部')
  expect(quote).not.toMatch(/资料目录|流程清单/u)
})

it.each([32, 33])('%i 项普通列表和强调不绑定整节，脚注和限制仍随所属条款交付', (count) => {
  for (const label of ['* 资料项', '**资料项**', '*资料项*', '*资料_项*']) {
    const lines = Array.from({ length: count }, (_, i) => label + i + '\n' + '甲'.repeat(1530))
    const body = [
      '# 清单',
      '[^1]: 需核对原件',
      '    附加说明',
      '*注：折扣另计',
      '* 仅限本人',
      ...lines,
      '目标 ID-A001[^1]',
      '# 其他',
      'ID-B002',
    ].join('\n')
    const quote = excerpts(body, 'ID-A001')
    expect(Buffer.byteLength(quote)).toBeLessThan(5500)
    expect(quote).toContain('[^1]: 需核对原件\n    附加说明')
    expect(quote).toContain('*注：折扣另计')
    expect(quote).toContain('* 仅限本人')
    expect(excerpts(body, 'ID-B002')).not.toMatch(/核对|折扣|本人/u)
  }
  // 复现审查手册的字节数。旧切分遇到第 33 个星号时退化为整篇一个父块。
  const rows = Array.from(
    { length: count },
    (_, i) =>
      '* ' + String(i).padStart(2, '0') + ' ' + '甲'.repeat(230) + '\n' + '乙'.repeat(1306) + '\n',
  )
  const body = rows.join('') + '文ID-A001'
  expect(Buffer.byteLength(body)).toBe(count === 32 ? 147_690 : 152_305)
  const parts = fileSections('手册', body, source(body))
  expect(new Set(parts.map((part) => part.unit)).size).toBe(count + 1)
  expect(Buffer.byteLength(excerpts(body, 'ID-A001'))).toBeLessThan(4608)
})

it('嵌套标题、前言和围栏保持层级，条件与例外绑定同一个条款，下一条不受影响', () => {
  const text = [
    '编制说明',
    '# 制度',
    '## 跨区上限',
    '甲'.repeat(4000),
    '~~~md',
    '## 伪标题',
    '~~~',
    '### 例外',
    '另经批准不受限。',
    '## 市内标准',
    '乙',
  ].join('\n')
  const parts = fileSections('差旅', text, source(text))
  expect(parts.map((p) => p.chunk.content).join('')).toBe(text)
  expect(parts[0]!.unit.heading_path).toEqual(['差旅'])
  const limit = parts.find(({ chunk }) => chunk.content.includes('甲'))!
  expect(limit.unit.heading_path).toEqual(['差旅', '制度', '跨区上限'])
  expect(parts.filter((p) => p.unit === limit.unit).length).toBeGreaterThan(1)
  expect(limit.unit.exceptions.some((s) => s.start_line <= 8 && s.end_line >= 9)).toBe(true)
  expect(parts.at(-1)!.unit.heading_path).toEqual(['差旅', '制度', '市内标准'])
  expect(parts.at(-1)!.unit.exceptions.map((s) => s.start_line)).toEqual([2])
})

it('层级标题兼容 BOM 和下划线，子节携带上层明确范围，后续同级章不继承', () => {
  const body = '\uFEFF制度\n====\n适用范围：仅限华东\n生效日期：2026年\n住宿\n----\n甲\n# 其他\n乙'
  const parts = fileSections('手册', body, source(body))
  const item = parts.find(({ chunk }) => chunk.content.includes('甲'))!
  expect(item.unit.heading_path).toEqual(['手册', '制度', '住宿'])
  expect(item.unit.exceptions).toMatchObject([
    { start_line: 1, end_line: 1 },
    { start_line: 3, end_line: 4 },
  ])
  expect(parts.at(-1)!.unit.exceptions).toEqual([])
  expect(parts.map(({ chunk }) => chunk.content).join('')).toBe(body)
})

it('大表后半段仍绑定表头和末尾备注，跨行表格记录不被父块切断', () => {
  const rows = [
    '物品,说明,数量（件）',
    ...Array.from({ length: 750 }, (_, i) => i + ',"测试\n续行",2'),
    '注：已扣除退货',
  ]
  const body = rows.join('\n')
  const map = csvMap(
    3,
    rows.map((row) => row.split('\n').length),
  )
  Object.assign(map.regions.at(-1)!, { role: 'footnote', reviewRequired: true, endColumn: 1 })
  const parts = fileSections('库存', body, map)
  expect(parts.map((p) => p.chunk.content).join('')).toBe(body)
  const middle = parts[Math.floor(parts.length / 2)]!.unit
  expect(middle.exceptions).toMatchObject([
    { start_line: 1, end_line: 1 },
    { start_line: 1502, end_line: 1502 },
  ])
  for (const unit of new Set(parts.map((part) => part.unit))) {
    expect(unit.anchor.start_line === 1 || unit.anchor.start_line % 2 === 0).toBe(true)
    expect(unit.anchor.end_line === 1502 || unit.anchor.end_line % 2 === 1).toBe(true)
  }
})

it('合并表题、真实列头和附注随长工作表的远端数据复读', () => {
  const lines = [
    '华东有效订单\t',
    '项目\t金额（元）',
    ...Array.from({ length: 800 }, (_, i) => '材料采购项目' + i + '\t100'),
    '注：小计不含运费\t',
  ]
  const body = lines.join('\n')
  const parts = fileSections('订单', body, {
    ...source(body),
    format: 'xlsx',
    regions: lines.map((_line, i) => ({
      kind: 'cells',
      role: i === 0 ? 'caption' : i === lines.length - 1 ? 'footnote' : 'table',
      sheet: '订单明细',
      firstLine: i + 1,
      lastLine: i + 1,
      startRow: i + 1,
      endRow: i + 1,
      startColumn: 1,
      endColumn: 2,
      reviewRequired: i === lines.length - 1,
    })),
  })
  expect(parts.map(({ chunk }) => chunk.content).join('')).toBe(body)
  const unit = parts.find(({ chunk }) => chunk.content.includes('项目520'))!.unit
  expect(unit.exceptions).toMatchObject([
    { start_line: 1, end_line: 2 },
    { start_line: 803, end_line: 803 },
  ])
})

it('单个逻辑记录长于父块时采用一个证据单元和多条检索片段', () => {
  const body = '甲,"' + '条款😀'.repeat(800) + '\n补充",1'
  const parts = fileSections('说明', body, csvMap(3, [2]))
  expect(parts.length).toBeGreaterThan(1)
  expect(new Set(parts.map((p) => p.unit)).size).toBe(1)
  expect(parts[0]!.unit.anchor.end_line).toBe(2)
})

it('不同工作表隔离路径和表头，连续页同一段落保留跨页摘录', () => {
  const cells = {
    kind: 'cells',
    startRow: 1,
    endRow: 1,
    startColumn: 1,
    endColumn: 2,
    role: 'table',
  } as const
  const body = '一季度\n二季度'
  const parts = fileSections('年度', body, {
    ...source(body),
    format: 'xlsx',
    regions: [
      { ...cells, firstLine: 1, lastLine: 1, sheet: '甲' },
      { ...cells, firstLine: 2, lastLine: 2, sheet: '乙' },
    ],
  })
  expect(parts.map((p) => p.unit.heading_path)).toEqual([
    ['年度', '甲'],
    ['年度', '乙'],
  ])
  expect(parts[1]!.unit.exceptions).toEqual([])
  const pdf = fileSections('年度', body, {
    ...source(body),
    format: 'pdf',
    regions: [1, 2].map((page) => ({
      kind: 'page',
      page,
      method: 'native',
      box: [0, 0, 1, 1],
      firstLine: page,
      lastLine: page,
    })),
  })
  expect(pdf[0]!.unit.anchor).toMatchObject({ start_line: 1, end_line: 2 })
})

it('随机中英文、连续空行、段落和超长单行均可按 UTF-8 字节与 LF 行号无损回放', () => {
  return fc.assert(
    fc.property(
      fc.array(
        fc.constantFrom(
          '😀',
          '甲乙',
          'abc',
          '\r\n',
          '\n',
          '\n# 标题\n',
          ' ',
          '。',
          '文'.repeat(520),
        ),
        { minLength: 1, maxLength: 50 },
      ),
      (pieces) => {
        const body = '序' + pieces.join('')
        const raw = Buffer.from(body)
        const parts = fileSections('文档', body, source(body))
        expect(parts.map((p) => p.chunk.content).join('')).toBe(body)
        for (const [ordinal, { unit, chunk }] of parts.entries()) {
          expect(chunk.ordinal).toBe(ordinal)
          expect(chunk.anchor.start_offset).toBeGreaterThanOrEqual(unit.anchor.start_offset)
          expect(chunk.anchor.end_offset).toBeLessThanOrEqual(unit.anchor.end_offset)
          for (const a of [chunk.anchor, unit.anchor, ...unit.exceptions]) {
            expect(a.end_offset).toBeGreaterThan(a.start_offset)
            expect(a.start_line).toBe(raw.subarray(0, a.start_offset).toString().split('\n').length)
            expect(a.end_line).toBe(
              raw
                .subarray(0, a.end_offset - 1)
                .toString()
                .split('\n').length,
            )
            expect(raw.subarray(a.start_offset, a.end_offset).toString()).not.toContain('\ufffd')
          }
          expect(raw.subarray(chunk.anchor.start_offset, chunk.anchor.end_offset).toString()).toBe(
            chunk.content,
          )
        }
      },
    ),
  )
})

it('连续流水按完整记录组织，保留适用范围和续行，减少远端查询所需的正文', () => {
  const rows = Array.from(
    { length: 160 },
    (_, i) => 'RK-' + String(i).padStart(3, '0') + '　西区　签收　换单待复核',
  )
  rows[72] += '\n  附件不得单独办理'
  const body = ['# 流水', '适用范围：仓库', '', ...rows, '备注：以复核单为准'].join('\n')
  const quote = excerpts(body, 'RK-072')
  expect(quote).toContain('适用范围：仓库')
  expect(quote).toContain('备注：以复核单为准')
  expect(quote).toContain(rows[72])
  expect(Buffer.byteLength(quote)).toBeLessThan(2500)
  expect(quote).not.toContain('RK-159')
  const parts = fileSections('手册', body, source(body))
  expect(parts.every(({ chunk }) => chunk.content.trim())).toBe(true)
  expect(parts.map(({ chunk }) => chunk.content).join('')).toBe(body)
})

it('检索子块出现极短尾片或纯空白时自动重新分配，不改变父证据和连续编号', () => {
  for (const body of [
    '甲'.repeat(513),
    '乙'.repeat(512) + '😀',
    '甲'.repeat(500) + ' '.repeat(1900) + '乙'.repeat(500),
  ]) {
    const parts = fileSections('手册', body, source(body))
    expect(parts.map(({ chunk }) => chunk.content).join('')).toBe(body)
    expect(new Set(parts.map((p) => p.unit)).size).toBe(1)
    expect(parts.every(({ chunk }) => Buffer.byteLength(chunk.content.trim()) >= 128)).toBe(true)
  }
})

it('密集段落中夹有整条超长记录时退回原结构，不能为了缩短父块截断记录', () => {
  const rows = Array.from({ length: 20 }, (_, i) => '- ' + i + ' 已按要求复核。')
  rows.splice(9, 0, '- ' + '超长记录'.repeat(300) + '。')
  const body = rows.join('\n')
  const spans = (version: 'structure-v3' | 'structure-v4') =>
    [...new Set(fileSections('手册', body, source(body), version).map((p) => p.unit))].map(
      (u) => u.anchor,
    )
  expect(spans('structure-v3')).toHaveLength(1)
  expect(spans('structure-v4')).toEqual(spans('structure-v3'))
})
