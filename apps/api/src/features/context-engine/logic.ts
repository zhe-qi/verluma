import { comparableClaim } from '#shared/context-engine/claims'
import { identifierPattern as identifier } from '#shared/context-engine/postings'
import {
  locationFor,
  type ContextEntry,
  type ContextRequest,
  type ContextView,
} from '@verluma/contract'

import type { VerifiedUnit } from './repo.ts'

// 纯文本 P0 以完整 JSON 的 UTF-8 字节计量，每字节一单位，不估算外部模型词元。
export function inputSize(query: string, entries: readonly ContextEntry[]) {
  return new TextEncoder().encode(JSON.stringify({ query, entries })).length
}

export function projectEntry(unit: VerifiedUnit, ref: string): ContextEntry {
  return {
    id: unit.id,
    basis: {
      kind: 'document',
      ...(unit.valid_from && { validFrom: unit.valid_from }),
      ...(unit.valid_to && { validTo: unit.valid_to }),
    },
    text: [unit.excerpt, ...unit.extra].join('\n'),
    citations: [unit.anchor, ...unit.exceptions].map((span) => ({
      ref,
      revision: unit.revision_id,
      location: [...unit.heading_path, `第 ${span.start_line}–${span.end_line} 行`].join(' / '),
      precision: 'exact',
      ...(unit.source_map && {
        source: locationFor(unit.source_map, span.start_line, span.end_line),
      }),
      anchor: {
        kind: 'span',
        headingPath: [...unit.heading_path],
        startLine: span.start_line,
        endLine: span.end_line,
        startOffset: span.start_offset,
        endOffset: span.end_offset,
      },
    })),
  }
}

// 仅从单锚点的不可变原文抽取一个连续区间。多锚点是绑定例外，整组保留。
// 空行分隔段落，表格、列表、代码围栏和无法确定边界的结构不拆开。
function compact(entry: ContextEntry, plan: SearchPlan): ContextEntry {
  const citation = entry.citations[0]!
  if (citation.source || entry.citations.length !== 1 || /\r|```|~~~|^ {4}|^\t/m.test(entry.text)) {
    return entry
  }
  const { anchor } = citation
  const lines = entry.text.split('\n')
  let first = lines.length
  let last = -1
  let matched = false
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.trim()) {
      continue
    }
    const start = i
    while (lines[i + 1]?.trim()) {
      i++
    }
    const content = lines.slice(start, i + 1).join('\n')
    const row = features(plan, { title: '', content })
    const hit =
      row.literal ||
      row.words.length > 0 ||
      row.pairs.length >= 2 ||
      (plan.codes.length > 0 && row.exact)
    // 对范围、前置条件、否定、例外和补充说明宁可多留。摘要始终标明预算缺口。
    if (
      hit ||
      /例外|除外|除非|限制|范围|适用|条件|前提|否则|若|如果|需要|仅|须|禁止|不|无|只|但|注意|特殊|另|除|应当|不得|才|有效|过期|[：:]\s*$/u.test(
        content,
      )
    ) {
      matched ||= hit
      first = Math.min(first, start)
      last = i
    }
  }
  if (!matched || last < first) {
    return entry
  }
  const text = lines.slice(first, last + 1).join('\n')
  const startOffset =
    anchor.startOffset + Buffer.byteLength(lines.slice(0, first).join('\n')) + (first ? 1 : 0)
  const startLine = anchor.startLine + first
  const endLine = anchor.startLine + last
  const endOffset = startOffset + Buffer.byteLength(text)
  if (endLine > anchor.endLine || endOffset > anchor.endOffset) {
    return entry
  }
  const summary = {
    ...entry,
    text,
    citations: [
      {
        ...citation,
        location: [...anchor.headingPath, `摘录第 ${startLine}–${endLine} 行`].join(' / '),
        anchor: { ...anchor, startLine, endLine, startOffset, endOffset },
      },
    ],
  }
  return inputSize('', [summary]) < inputSize('', [entry]) ? summary : entry
}

export function compileContext(
  input: ContextRequest,
  runId: string,
  candidates: readonly ContextEntry[],
  stale: boolean,
  layered?: SearchPlan,
): ContextView | undefined {
  const limit = Math.min(input.maxInputTokens ?? 131072, 131072)
  const entries: ContextEntry[] = []
  if (inputSize(input.query, entries) > limit) {
    return undefined
  }
  const seen = new Map<string, ContextEntry>()
  for (const candidate of candidates) {
    if (!seen.has(candidate.id)) {
      seen.set(candidate.id, candidate)
    }
  }
  const compress = layered && inputSize(input.query, [...seen.values()]) > limit
  for (const candidate of seen.values()) {
    const base = compress ? compact(candidate, layered) : candidate
    if (inputSize(input.query, [...entries, base]) <= limit) {
      entries.push(base)
    }
  }
  // 先尽量覆盖，再按稳定排名展开，任何一次展开都不得挤掉其他已选条款。
  if (compress) {
    for (const [index, base] of entries.entries()) {
      const full = seen.get(base.id)!
      if (full !== base && inputSize(input.query, entries.with(index, full)) <= limit) {
        entries[index] = full
      }
    }
  }
  const coverage: ContextView['coverage'] = [
    {
      needId: 'document',
      result: entries.length
        ? { status: 'supported', entryIds: entries.map((e) => e.id) }
        : {
            status: 'gap',
            reason: candidates.length ? 'budget' : stale ? 'unavailable' : 'noEvidence',
          },
    },
  ]
  if (entries.length && entries.length < seen.size) {
    coverage.push({ needId: 'remainingDocuments', result: { status: 'gap', reason: 'budget' } })
  }
  if (entries.some((e) => e !== seen.get(e.id))) {
    coverage.push({ needId: 'remainingText', result: { status: 'gap', reason: 'budget' } })
  }
  if (input.task === 'explainExport') {
    coverage.push({ needId: 'selfExport', result: { status: 'gap', reason: 'notChecked' } })
  }
  return { version: 1, runId, degraded: stale, entries, coverage }
}
// 分词只生成候选，不改变原文或引用偏移。结构化标识符不拆成共享前缀。
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const stop = new Set(
  '怎么 怎样 如何 为什么 什么 哪些 是否 能否 可以 需要 还是 应该 怎么办 多少 多久 哪里 哪个 几次 一次 什么样 之后 还有 可能 已经 没有 如果 再次 继续 分别 进行 一个 不能'.split(
    ' ',
  ),
)
// 同一个静态表达式供 PostgreSQL 和本地复核使用。路径、选项和大小写均为标识的一部分。

const structured = /[_.:/-]|[a-z][A-Z]|[a-zA-Z]\d|\d[a-zA-Z]/
const numeric = /^\d+(?:[./:-]\d+)+$/

// 限定在自然语言问句中。保留独立检索、引用和技术上下文的精确标识约束。
export function englishQuestion(query: string) {
  return (
    /^(?:what|where|when|which|who|whose|why|how|did|does|do|is|are|was|were|can|has|have|would|could)\s/i.test(
      query.trim(),
    ) &&
    /\b[a-z]+\s+[a-z]+\s+[a-z]+/i.test(query) &&
    !/[\u0060"“”‘’]|(?:^|\s)'|\b(?:id|sku|identifier|code|error|key|slug|path|file|url|endpoint|command|option|flag|package|tag|branch|version|exact)\b/i.test(
      query,
    )
  )
}

function proseToken(token: string, next: string | undefined) {
  return (
    /^[A-Z]?[a-z]+(?:-[A-Z]?[a-z]+)+$/.test(token) ||
    /^(?:and\/or|[a-z]+s\/[a-z]+s)$/.test(token) ||
    /^\d+(?:st|nd|rd|th)$/.test(token) ||
    (next === '.' && /^[A-Z](?:\.[A-Z])+$/.test(token))
  )
}

export interface Passage {
  title: string
  content: string
}

export type Segment = (text: string) => string[]
export const icuSegment: Segment = (text) => Array.from(segmenter.segment(text), (s) => s.segment)
export function planSearch(query: string, segment: Segment = icuSegment) {
  const words = new Set<string>()
  const pairs = new Set<string>()
  const codes = new Set<string>()
  const prose = englishQuestion(query)
  for (const match of query.matchAll(identifier)) {
    const token = match[0]
    if (structured.test(token) && !numeric.test(token)) {
      if (prose && proseToken(token, query[match.index + token.length])) {
        words.add(token.toLowerCase())
        for (const part of token.toLowerCase().split(/[-/]/)) {
          words.add(part)
        }
      } else {
        codes.add(token)
      }
    } else {
      words.add(token.toLowerCase())
    }
  }
  for (const [run] of query.matchAll(/\p{Script=Han}+/gu)) {
    for (const token of segment(run)) {
      if (token.length > 1 && !stop.has(token)) {
        words.add(token)
      }
    }
    const chars = Array.from(run)
    for (let i = 1; i < chars.length; i++) {
      const pair = chars[i - 1]! + chars[i]!
      if (!stop.has(pair)) {
        pairs.add(pair)
      }
    }
  }
  const terms = [...new Set([query.toLowerCase(), ...codes, ...words, ...pairs])].slice(0, 64)
  return {
    query,
    terms,
    codes: [...codes],
    words: [...words].slice(0, 32),
    pairs: [...pairs].slice(0, 48),
  }
}

export type SearchPlan = ReturnType<typeof planSearch>

export function features(plan: SearchPlan, passage: Passage) {
  const source = passage.title + '\n' + passage.content
  const text = source.toLowerCase()
  const tokens = plan.codes.length ? new Set(source.match(identifier)) : new Set<string>()
  const exact = plan.codes.every((code) => tokens.has(code))
  const words = plan.words.filter((w) => text.includes(w))
  const pairs = plan.pairs.filter((p) => text.includes(p))
  const literal = text.includes(plan.query.toLowerCase())
  return { exact, words, pairs, literal, title: passage.title.toLowerCase() }
}

// 单个换行可能只是排版折行。保留它两侧的语义，空段、标题、新列表项才另起记录。
function* statementParagraphs(text: string) {
  let lines: string[] = []
  for (const raw of text.split(/\r\n?|\n/u)) {
    const line = raw.trim()
    const heading = /^#{1,6}[ \t]/u.test(line)
    if (!line || heading || /^(?:[-+*]|\d{1,9}[.)、])[ \t]/u.test(line)) {
      if (lines.length) {
        yield lines.join('\n')
        lines = []
      }
    }
    if (heading) {
      yield line
    } else if (line) {
      lines.push(line)
    }
  }
  if (lines.length) {
    yield lines.join('\n')
  }
}

function* statementClauses(text: string, relation = false) {
  const pattern = relation
    ? /([^。;；!?！？]+)([。;；!?！？]|$)/gu
    : /([^。；!?！？]+)([。；!?！？]|$)/gu
  for (const block of statementParagraphs(text)) {
    for (const part of block.matchAll(pattern)) {
      const clause = part[1]!.trim()
      if (clause && part[2] !== '?' && part[2] !== '？') {
        yield clause
      }
    }
  }
}

function* reviewClauses(text: string) {
  for (const sentence of statementClauses(text, true)) {
    // 待批说明约束整个句子的正例，但不能删除“审批未通过，不得保存……”中的禁令。
    const pending =
      /(?:待(?:批|审|定|确认|核实|生效)|审批中|未(?:决|获批|批准|审批|通过|生效)|尚未|已作废|已失效|已撤销|征求意见|拟议)/u.test(
        sentence,
      )
    for (const part of sentence.split(/[，,]/u)) {
      const line = part.trim()
      if (line && !line.includes('\n')) {
        yield { line, pending }
      }
    }
  }
}

// 相关度只负责找候选。定位判定单独核对原句，不能把相邻编号、问题本身或带否定的反例当成答案。
export function locates(plan: SearchPlan, { title, content }: Passage) {
  const query = plan.query
    .replace(
      /^(?:请问|请?帮(?:我|忙)?(?:查询?|找|搜索?)(?:一下)?|请查(?:询|一下)|请?(?:总结|概括|归纳|整理)(?:一下)?)\s*/u,
      '',
    )
    .replace(/[。？?]+$/u, '')
    .trim()
  if (!query) {
    return false
  }
  const exactId = plan.codes.length === 1 && plan.codes[0] === query
  if (exactId) {
    return (
      content.match(identifier)?.includes(query) ||
      title.match(identifier)?.includes(query) ||
      false
    )
  }
  const field = /^(.{2,128}?)(?:应为|为|是|有)?(?:多少|几)([\p{Script=Han}%％]{0,8})$/u.exec(query)
  if (field) {
    const name = field[1]!.trim()
    const unit = field[2]
    for (const line of statementClauses(content)) {
      const clause = line.replace(/^(?:[-*]|#{1,6})\s+/u, '')
      if (!clause.startsWith(name)) {
        continue
      }
      const value =
        /^(?:是|为|[:：])\s*([+-]?\d+(?:\.\d+)?|[零一二两三四五六七八九十百千]+)\s*([\p{Script=Han}%％]{0,8})$/u.exec(
          clause.slice(name.length).trim(),
        )
      if (!value || (unit && unit !== value[2])) {
        continue
      }
      if (
        !value[2] ||
        /^(?:元|万元|天|日|周|月|年|个?工作日|个?自然日|个月|秒|分钟|小时|公里|千米|米|千克|公斤|吨|次|张|份|人|件|台|个|条|本|支|箱|[%％])$/u.test(
          value[2],
        )
      ) {
        return true
      }
    }
    return false
  }
  if (
    /能否|可否|是否|有没有|可不可以|是不是|为什么|怎么|如何|哪些|哪个|哪[天里年个]|什么|多少|多久|几[天月年次个]|[吗么呢吧嘛]$/u.test(
      query,
    )
  ) {
    return false
  }
  // 涉及完整陈述时只接受完整原句。普通主题或字面检索可以落在原文的一部分。
  const statement =
    /允许|准许|禁止|可以|不可|不能|不得|不准|确认|已[经审通完]|必须|应当|[为是]\s*[+-]?\d/u.test(
      query,
    )
  if (!statement && title === query) {
    return true
  }
  for (const text of statementClauses(content)) {
    if (text === query) {
      return true
    }
    if (statement) {
      continue
    }
    const offset = text.indexOf(query)
    if (offset < 0) {
      continue
    }
    const before = text.slice(Math.max(0, offset - 8), offset)
    const after = text.slice(offset + query.length, offset + query.length + 12)
    if (
      /(?:不|未|从未|禁止|并非|不是|无法|否认|不得|不能|没有)\s*$/u.test(before) ||
      /^\s*(?:未核实|尚未|未知|待定|不成立|有误|不正确|是假|的说法|并非)/u.test(after)
    ) {
      continue
    }
    if (
      (/^\d/u.test(query) && /[\d.]$/u.test(before)) ||
      (/\d$/u.test(query) && /^[\d.]/u.test(after))
    ) {
      continue
    }
    return true
  }
  return false
}

// 主题共现只能用于召回。操作和对象须相邻，且有明确的指令、许可或前置条件。
function supportsProcedure(line: string, terms: readonly string[]) {
  const [first, second] = terms
  if (!first || !second) {
    return false
  }
  const text = line.replaceAll(/\s/gu, '')
  const subject = first + second
  if (text.endsWith(subject)) {
    return /^(?:请|应当|应|必须|须|允许|可以|可)?(?:新增|创建|新建|起草|保存)$/u.test(
      text.slice(0, -subject.length),
    )
  }
  if (text.startsWith(subject)) {
    return /^(?:(?:应当|应|必须|须|允许|可以|可)(?:新增|创建|新建|起草|保存)|(?:新增|创建|新建|起草|保存)前(?:请|应当|应|必须|须|需要|需).+)$/u.test(
      text.slice(subject.length),
    )
  }
  // 声明额外条件的步骤也允许直接描述前置关系，如“报销需要双人验票，临时通行证除外”。
  return (
    terms.length > 2 &&
    text.startsWith(first) &&
    text.endsWith(second) &&
    /^(?:应当|应|必须|须|需要|需)$/u.test(text.slice(first.length, -second.length))
  )
}

function assignedCode(after: string) {
  const value = after.match(identifier)?.[0]
  if (!value || !/^[a-zA-Z]/u.test(value)) {
    return undefined
  }
  const offset = after.indexOf(value)
  const operator = after.slice(0, offset).replaceAll(/[”」"’(\s（]/gu, '')
  if (
    /^[\s）)]*$/u.test(after.slice(offset + value.length)) &&
    /^(?:的)?(?:(?:设置|使用|选用|采用|沿用|指定)?(?:字典类型|字典|类型|值域)?(?:编码|代码|编号)(?:改为|应为|为|是|[=:：])?|(?:使用|选用|采用|沿用|指定)(?:字典类型|字典|类型|值域)?)$/u.test(
      operator,
    )
  ) {
    // 使用另一个值域不表示对象改码，只有明确的编码或字典类型绑定才能反驳。
    return { value, explicit: /(?:编码|代码|编号|字典类型)/u.test(operator) }
  }
}

// 名称和编码必须在同一分句。只有显式的绑定或否定才能推翻已获得的原件，普通日志不能作为反例。
export function reviewRelation(terms: readonly string[], passage: Passage) {
  if (
    !terms.length ||
    terms.length > 4 ||
    terms.some((term) => !term.trim() || term.length > 512)
  ) {
    return 'unrelated'
  }
  const contains = (source: string, term: string) =>
    /^[A-Za-z0-9_./:-]+$/u.test(term)
      ? source.match(identifier)?.includes(term) === true
      : source.includes(term)
  const [code, name] = terms
  const identity = terms.slice(0, 2)
  const coded = !!(name && code && /^[a-zA-Z][A-Za-z0-9_./:-]*$/u.test(code))
  const topics = terms
    .slice(2)
    .every((term) => contains(passage.title, term) || contains(passage.content, term))
  let supports = false
  let refutes = false
  for (const text of [passage.title, passage.content]) {
    // 标题可帮助找到适用主题、提示反例，不能替待批或空白正文提供支持。
    const eligible = topics && text === passage.content
    for (const { line, pending } of reviewClauses(text)) {
      if (/(?:是否|待核实|可能|假设|尚待确认|传闻|疑似|吗\s*$)/u.test(line)) {
        continue
      }
      // 禁令可在操作前列出受限主体、条件或方式，仍只在同一分句核对目标和动作。
      const prohibition = /(?:禁止|不得|不允许|不准|不可|不能|严禁|不要|不应|不许|请勿)/u.exec(line)
      const denied =
        prohibition &&
        (coded
          ? /(?:使用|选用|采用|沿用|指定|设置|设为|绑定|编码|代码|编号|为)/u
          : /(?:新增|创建|新建|建立|起草|保存|提交)/u
        ).test(line.slice(prohibition.index))
      if (coded && name) {
        const offset = line.indexOf(name)
        if (offset < 0) {
          continue
        }
        const before = line.slice(0, offset).trimEnd()
        const after = line.slice(offset + name.length)
        if (
          (before &&
            !(denied && /(?:将|把|对|的)$/u.test(before)) &&
            !/(?:[^\p{L}\p{N}]|名为|名称为|对应|归属|维护|配置|新增|字段|字典类型|选用|使用|指定|关于|用于)$/u.test(
              before,
            )) ||
          !/^(?:$|[^\p{L}\p{N}]|的|应|已|对应|必须|使用|选用|采用|沿用|值为|字典|类型|编码|代码|编号|不|并非|为|是|禁止|严禁|请勿|只能|须)/u.test(
            after,
          ) ||
          /(?:日志|报错|异常堆栈|查询失败|未命中)/u.test(line)
        ) {
          continue
        }
      }
      if (identity.every((term) => contains(line, term))) {
        if (
          denied ||
          /(?:不是|并非|不属于|不(?:再)?使用|不对应|有误|误写|误用|废弃|不再是|不为|不等于)/u.test(
            line,
          )
        ) {
          refutes = true
          continue
        }
        if (!pending && !coded && eligible && supportsProcedure(line, terms)) {
          supports = true
        }
      }
      if (!pending && name && coded) {
        const assigned = assignedCode(line.slice(line.indexOf(name) + name.length))
        if (assigned) {
          refutes ||= assigned.explicit && assigned.value !== code
          supports ||= assigned.value === code && eligible
        }
      }
    }
  }
  if (refutes) {
    return supports ? 'conflict' : 'refutes'
  }
  return supports ? 'supports' : 'unrelated'
}

// 只在已经过受众过滤的短名单中统计词频，避免其他集合改变排名。
export function rankCandidates<T extends Passage>(
  plan: SearchPlan,
  candidates: readonly T[],
  scores?: readonly number[],
) {
  const rows = candidates
    .map((item, index) => ({ item, index, ...features(plan, item) }))
    .filter((r) => r.exact && (r.literal || plan.codes.length || r.words.length || r.pairs.length))
  if (scores) {
    // 词法门槛和标识符匹配不依赖后端。纯标识符和逐字命中不因分词器丢弃标点而漏检。
    return rows
      .map((row) => ({ ...row, score: scores[row.index]! }))
      .filter(
        (r) =>
          r.literal ||
          plan.codes.length ||
          (r.score > 0 &&
            (r.words.length >= 2 ||
              r.pairs.length >= 3 ||
              (r.words.length === 1 && plan.words.length <= 1))),
      )
      .sort((a, b) => Number(b.literal) - Number(a.literal) || b.score - a.score)
      .slice(0, 16)
  }
  const frequency = new Map<string, number>()
  for (const row of rows) {
    for (const term of new Set([...row.words, ...row.pairs])) {
      frequency.set(term, (frequency.get(term) ?? 0) + 1)
    }
  }
  const scored = rows
    .map((row) => {
      const text = row.item.content.toLowerCase()
      const weight = (term: string) => {
        const count = text.split(term, 6).length - 1
        return (
          (1 + Math.log((1 + rows.length) / (frequency.get(term)! + 1))) *
          (row.title.includes(term) ? 1.6 : 1) *
          (1 + Math.log1p(count) * 0.55)
        )
      }
      const sum = (terms: string[]) => terms.reduce((n, t) => n + weight(t), 0)
      const matched = sum(row.words) + sum(row.pairs) * 0.45
      const score = matched / (0.8 + (0.2 * row.item.content.length) / 600) + (row.literal ? 12 : 0)
      return { ...row, score }
    })
    .sort((a, b) => b.score - a.score)
  const best = scored[0]?.score ?? 0
  return scored
    .filter(
      (row) =>
        row.literal ||
        plan.codes.length ||
        ((row.words.length >= 2 ||
          row.pairs.length >= 3 ||
          (row.words.length === 1 && plan.words.length <= 1)) &&
          row.score >= best * 0.43),
    )
    .slice(0, 16)
}
export function rankPassages<T extends Passage>(plan: SearchPlan, candidates: readonly T[]) {
  return rankCandidates(plan, candidates).map((r) => r.item)
}

// 每路按稳定输入顺序处理同分。两路已在同一受权快照内，序号一一对应不可变片段。
export function fuseCandidates<T extends Passage>(
  plan: SearchPlan,
  candidates: readonly T[],
  lexical: ReturnType<typeof rankCandidates<T>>,
  scores?: readonly number[],
  minimum = 1,
  fusion: Fusion = 'rrf',
  lexicalWeight = 0.5,
  rewrites: readonly ReturnType<typeof rankCandidates<T>>[] = [],
) {
  const vector = scores
    ? candidates
        .map((item, index) => ({ item, index, score: scores[index]! }))
        .filter((row) => row.score >= minimum && features(plan, row.item).exact)
        .sort((a, b) => b.score - a.score)
        .slice(0, 16)
    : []
  const weight =
    fusion === 'rrf' || !Number.isFinite(lexicalWeight)
      ? 0.5
      : Math.max(0, Math.min(1, lexicalWeight))
  // 每个需求内，原问及其改写属于同一词法通道。仅保留每条证据的最佳名次。
  // 同名次取较高分，保证交换改写顺序后原始分数和归一化结果也一致。
  const channel = (routes: readonly (readonly { index: number; score: number }[])[]) => {
    const best = new Map<number, { rank: number; score: number }>()
    for (const route of routes) {
      for (const [position, { index, score }] of route.entries()) {
        const current = best.get(index)
        const rank = position + 1
        if (!current || rank < current.rank || (rank === current.rank && score > current.score)) {
          best.set(index, { rank, score })
        }
      }
    }
    const values = [...best.values()].map((r) => r.score)
    const min = Math.min(...values)
    const max = Math.max(...values)
    // 两个异号有限值的差也可能溢出，先按同一比例缩小再求差。
    const scale = Number.isFinite(max - min) ? 1 : 2
    const contribution = (index: number) => {
      const hit = best.get(index)
      if (!hit) {
        return 0
      }
      if (fusion !== 'normalized') {
        return 2 / (60 + hit.rank)
      }
      return max === min ? 1 : (hit.score / scale - min / scale) / (max / scale - min / scale)
    }
    return { best, contribution }
  }
  const words = channel([lexical, ...rewrites])
  const vectors = channel([vector])
  // 每个改写保留自己的前十六名到融合后，再限制最终条数。
  const indices = [...new Set([...words.best.keys(), ...vectors.best.keys()])]
  const rows = indices.map((index) => {
    const word = words.best.get(index)
    const dense = vectors.best.get(index)
    return {
      item: candidates[index]!,
      rank: word?.rank,
      score: word?.score,
      denseRank: dense?.rank,
      denseScore: dense?.score,
      fusionScore: scores
        ? weight * words.contribution(index) + (1 - weight) * vectors.contribution(index)
        : undefined,
      index,
    }
  })
  rows.sort(
    (a, b) => (scores ? b.fusionScore! - a.fusionScore! : a.rank! - b.rank!) || a.index - b.index,
  )
  return rows
    .filter((r) => !scores || (weight > 0 && r.rank) || (weight < 1 && r.denseRank))
    .slice(0, 16)
}

type Fusion = 'rrf' | 'weighted' | 'normalized'

// 改写只用于候选生成。供应方始终收到原问，不能从改写推导事实或增加付费调用。
function rewriteQuery(query: string) {
  const stripped = query.replace(
    /^(?:请问|请?帮(?:我|忙)?(?:查询?|找|搜索?)(?:一下)?|请查(?:询|一下))\s*/u,
    '',
  )
  const concise = stripped === query ? query : stripped.replace(/[？?。]+$/u, '')
  const joined = concise.replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '')
  return [concise, joined]
}

function splitNeeds(original: SearchPlan, segment: Segment | undefined) {
  const { query, codes } = original
  const clauses = query
    .split(/[？?；;。\n]+/u)
    .map((text) => text.trim())
    .filter(Boolean)
  if (clauses.length >= 2 && clauses.length <= 4) {
    const parts = clauses.map((text) => planSearch(text, segment))
    if (
      parts.every(
        (p) => p.codes.length || (!codes.length && (p.words.length >= 2 || p.pairs.length >= 3)),
      )
    ) {
      return parts
    }
  }
  // 只拆显式的多对象比较，普通联合约束继续要求完整共现。
  if (
    codes.length >= 2 &&
    codes.length <= 4 &&
    /分别|各自|对比|比较|区别|差异|差别|异同|逐一|各是|各有/u.test(query)
  ) {
    return codes.map((code) => ({ ...original, codes: [code] }))
  }
  return [original]
}

export function planRetrieval(
  query: string,
  options: {
    segment?: Segment
    resilient?: boolean
    rewrite?: (query: string) => readonly string[]
  } = {},
) {
  const { segment, resilient = true, rewrite = rewriteQuery } = options
  const original = planSearch(query, segment)
  const needs = resilient ? splitNeeds(original, segment) : [original]
  const rewrites: SearchPlan[] = []
  if (resilient && needs.length === 1) {
    const constraints = (text: string) =>
      text.match(/\d+(?:[./:-]\d+)*|不得|禁止|不|未|否|无|除非|除外|例外|仅|前|后/gu) ?? []
    const protectedTerms = constraints(query)
    for (const text of new Set(rewrite(query).slice(0, 2))) {
      const nextTerms = constraints(text)
      if (
        !text.trim() ||
        text.length > 4096 ||
        text === query ||
        protectedTerms.length !== nextTerms.length ||
        protectedTerms.some((term, index) => term !== nextTerms[index])
      ) {
        continue
      }
      const next = planSearch(text, segment)
      if (
        next.codes.length === original.codes.length &&
        next.codes.every((code) => original.codes.includes(code))
      ) {
        rewrites.push(next)
      }
    }
  }
  const groups = needs.map((need) => ({
    codes: need.codes,
    terms: [...new Set([need, ...rewrites].flatMap((p) => p.terms))].slice(0, 96),
  }))
  return { original, needs, rewrites, groups, pattern: identifier.source }
}

// 各路轮转合并，单个高频条件不能占满所有名额。只按不可变快照内的序号去重，
// 不合并正文相同、来源或适用范围不同的证据。
function interleave<A extends { index: number }>(routes: readonly A[][]) {
  if (routes.length === 1) {
    return routes[0]!
  }
  const seen = new Set<number>()
  const ranked: A[] = []
  for (let i = 0; i < 16; i++) {
    for (const route of routes) {
      const row = route[i]
      if (row && !seen.has(row.index)) {
        seen.add(row.index)
        ranked.push(row)
        if (ranked.length === 16) {
          return ranked
        }
      }
    }
  }
  return ranked
}

// 限额前检查同一条款的其他读法。只替换同一说法的重复项，不把补入的反例伪装成模型命中。
function protectAlternatives<T extends Passage>(
  needs: readonly SearchPlan[],
  candidates: readonly T[],
  rows: ReturnType<typeof fuseCandidates<T>>,
) {
  if (rows.length < 16 || rows.length === candidates.length) {
    return rows
  }
  const claims = (item: T) => {
    const matches: { key: string; rule: string }[] = []
    for (const fragment of item.content.split(/[。！？\n；]/u)) {
      const claim = comparableClaim(fragment)
      if (!claim) {
        continue
      }
      if (
        needs.some((plan) => {
          const hit = features(plan, { title: item.title, content: fragment })
          return (
            hit.exact &&
            (plan.codes.length || hit.literal || hit.words.length || hit.pairs.length >= 2)
          )
        })
      ) {
        matches.push(claim)
      }
    }
    return matches
  }
  const copies = new Map<string, number[]>()
  const head = new Set(rows.map((r) => r.index))
  const seen = new Map<string, Set<string>>()
  for (const [position, row] of rows.entries()) {
    const readings = claims(row.item)
    for (const { key, rule } of readings) {
      const variants = seen.get(key) ?? new Set<string>()
      if (variants.has(rule) && readings.length === 1) {
        const positions = copies.get(key) ?? []
        positions.push(position)
        copies.set(key, positions)
      }
      variants.add(rule)
      seen.set(key, variants)
    }
  }
  if (!copies.size) {
    return rows
  }
  for (const [index, item] of candidates.entries()) {
    if (head.has(index)) {
      continue
    }
    for (const { key, rule } of claims(item)) {
      const variants = seen.get(key)
      if (!variants || variants.has(rule)) {
        continue
      }
      const position = copies.get(key)?.pop()
      if (position !== undefined) {
        rows[position] = {
          item,
          index,
          rank: undefined,
          score: undefined,
          denseRank: undefined,
          denseScore: undefined,
          fusionScore: undefined,
        }
        variants.add(rule)
        break
      }
    }
  }
  return rows
}

// 多对象比较给各路留足候选；同路分数接近时扩池，首位明显领先时缩池。
// 融合分的差值可能只代表命中路数不同，不能据此缩池。实际输入还受组件容量与剩余额度约束。
export function rerankWidth(
  needs: number,
  ranked: readonly { score?: number; fusionScore?: number }[],
  capacity: number,
) {
  const score = (i: number) => ranked[i]?.fusionScore ?? ranked[i]?.score
  const best = score(0) ?? 0
  const width =
    needs > 1
      ? 16
      : ranked[0]?.fusionScore === undefined && best > 0 && (score(1) ?? best) < best * 0.6
        ? 4
        : best > 0 && (score(7) ?? 0) >= best * 0.85
          ? 12
          : 8
  return Math.max(0, Math.min(width, capacity, ranked.length))
}

export function rankRetrieval<T extends Passage>(
  plan: ReturnType<typeof planRetrieval>,
  candidates: readonly T[],
  options: {
    lexical?: boolean
    protect?: boolean
    lexicalScores?: readonly number[]
    vectorScores?: readonly number[]
    minScore?: number
    fusion?: Fusion
    lexicalWeight?: number
  } = {},
) {
  const rows = interleave(
    plan.needs.map((need) => {
      return fuseCandidates(
        need,
        candidates,
        options.lexical === false ? [] : rankCandidates(need, candidates, options.lexicalScores),
        options.vectorScores,
        options.minScore,
        options.fusion,
        options.lexicalWeight,
        options.lexical === false ? [] : plan.rewrites.map((p) => rankCandidates(p, candidates)),
      )
    }),
  )
  return options.protect ? protectAlternatives(plan.needs, candidates, rows) : rows
}

// 关联补查寻找配套条款和原句提到的单据。无主证据的普通查询只补充主题背景。
// 这里产生的排序不代表条款适用，也不能把相近编号当成同一业务对象。
const relationStop = new Set(
  '今天 以前 之后 有的 情况 收到 现在 不是 以后 自己 这里 是不 就能 这样 之前 不用 仍然 开始 这个 时候 所有 必须 应当 同时 办法 按照 这次 其中 以及 最后 要求 完成'.split(
    ' ',
  ),
)

function subjectVariant(code: string, token: string) {
  const name = code.toLowerCase()
  const other = token.toLowerCase()
  if (name === other || other.startsWith(name) || name.startsWith(other)) {
    return true
  }
  const prefix = name.match(/^[a-z]+(?=[_.:/-]|\d)/u)?.[0]
  return !!prefix && other.match(/^[a-z]+(?=[_.:/-]|\d)/u)?.[0] === prefix
}

function topical(plan: SearchPlan) {
  return [...new Set([...plan.words, ...plan.pairs])].filter(
    (t) => t.length > 1 && !relationStop.has(t) && !numeric.test(t) && !/^\d+$/u.test(t),
  )
}

export function planRelated(plan: SearchPlan, parents: readonly Passage[], recovery = false) {
  const query = new Set(topical(plan))
  const anchors = new Set<string>()
  const links = new Set<string>()
  let grounded = !plan.codes.length
  for (const { title, content } of parents.slice(0, 3)) {
    const inTitle = new Set(title.match(identifier))
    const lines: string[] = []
    let length = 0
    for (const line of content.slice(0, 16_384).split(/[\n。；！]/u)) {
      const codes = new Set(line.match(identifier))
      const mentions = plan.codes.some((code) => codes.has(code))
      if (
        plan.codes.length &&
        !mentions &&
        (!plan.codes.some((code) => inTitle.has(code)) ||
          [...codes].some((id) => structured.test(id) && !numeric.test(id)))
      ) {
        continue
      }
      lines.push(line)
      length += line.length
      if (length >= 768) {
        break
      }
    }
    if (!lines.length) {
      continue
    }
    grounded = true
    const topic = planSearch(title + ' ' + lines.join(' ').slice(0, 1024))
    for (const code of topic.codes) {
      if (code.length <= 96 && !plan.codes.some((id) => subjectVariant(id, code))) {
        links.add(code)
      }
    }
    for (const term of topical(topic)) {
      anchors.add(term)
    }
  }
  // 多对象均已在主证据中定位后，配套资料可以通过相同的完整编号交叉核对。
  const subjects =
    plan.codes.length > 1 && parents.some((p) => features(plan, p).exact) ? plan.codes : []
  const probes = [...new Set([...subjects, ...links, ...query, ...anchors])]
    .filter((t) => t.length <= 96)
    .slice(0, 64)
  if (!grounded || !probes.length) {
    return undefined
  }
  return {
    query,
    anchors,
    links,
    probes,
    subjects: plan.codes,
    shared: subjects,
    recovery,
    clauses: plan.query.split(/[，,。；;？?]/u).filter(Boolean),
    groups: [{ codes: [], terms: probes }],
    pattern: identifier.source,
  }
}

export function rankRelated<T extends Passage>(
  plan: NonNullable<ReturnType<typeof planRelated>>,
  candidates: readonly T[],
) {
  const terms = plan.probes.filter((t) => !plan.links.has(t) && !plan.shared.includes(t))
  const frequency = new Map<string, number>()
  const rows = candidates.flatMap((item) => {
    const text = item.title + '\n' + item.content
    const ids = new Set(text.match(identifier))
    const direct = [...plan.links].some((code) => ids.has(code))
    const shared = plan.shared.filter((code) => ids.has(code))
    const variant = (id: string) =>
      !plan.subjects.includes(id) && plan.subjects.some((code) => subjectVariant(code, id))
    if (!direct && [...ids].some(variant)) {
      // 索引表可能还有同系列其他行。至少两个完整目标各自独占一行才允许补入背景。
      const standalone = new Set<string>()
      if (shared.length >= 2) {
        for (const line of item.content.split('\n')) {
          const codes = line.match(identifier)
          if (codes?.length === 1 && shared.includes(codes[0]!)) {
            standalone.add(codes[0]!)
          }
        }
      }
      if (standalone.size < 2) {
        return []
      }
    }
    const linked = direct || shared.length >= 2
    const title = item.title.toLowerCase()
    const body = text.toLowerCase()
    const matches = terms.filter((t) => body.includes(t))
    for (const term of matches) {
      frequency.set(term, 1 + (frequency.get(term) ?? 0))
    }
    return [{ item, linked, matches, title }]
  })
  // 只有一个模糊公共词时不扩展。优先使用原句明确关联的编号，其次是问题与原文共同指向的主题。
  const ranked = rows
    .flatMap(({ item, linked, matches, title }) => {
      const independent = matches.filter((t) => !matches.some((u) => t !== u && u.includes(t)))
      const joint = matches.some((t) => plan.query.has(t) && title.includes(t))
      // 原问无种子时只补强主题。单个短词、数字或编号前缀都不能触发宽泛的兜底。
      if (plan.recovery && !matches.some((t) => /^\p{Script=Han}{3,}$/u.test(t))) {
        const body = independent.filter((t) => item.content.includes(t))
        if (
          body.length < 2 ||
          !body.some((t) => title.includes(t)) ||
          plan.clauses.filter((c) => body.some((t) => c.includes(t))).length < 2
        ) {
          return []
        }
      }
      if (
        !plan.recovery &&
        !linked &&
        (!independent.length || (independent.length < 2 && !joint))
      ) {
        return []
      }
      const score = matches.reduce(
        (total, term) => {
          const weight = 1 + Math.log((1 + rows.length) / (1 + frequency.get(term)!))
          return (
            total +
            weight *
              (plan.query.has(term) ? 1.8 : 1) *
              (term.length > 2 ? 1.5 : 1) *
              (title.includes(term) ? 1.35 : 1)
          )
        },
        linked ? 12 : 0,
      )
      return [{ item, score, linked }]
    })
    .sort((a, b) => b.score - a.score)
  const best = ranked[0]?.score ?? 0
  return ranked
    .filter((r) => r.linked || r.score >= best * 0.35)
    .slice(0, 4)
    .map((r) => r.item)
}
