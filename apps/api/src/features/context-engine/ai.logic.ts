import { z } from 'zod'

import { applicationDraft, documentConstraints } from '#shared/ai/document-goal'
import { comparableClaim } from '#shared/context-engine/claims'
import {
  ContextAssessmentInputSchema,
  type ContextAssessmentInput as Request,
  type ContextAssessment,
  type ContextEntry,
  type ContextView,
} from '@verluma/contract'

import { features, planSearch, type SearchPlan } from './logic.ts'

const explanations = {
  review: '原文含需人工核对的识别结果，请按位置与原件逐项复核，不据此做决定。',
  partial: '以下是当前可核实的摘录，仍有未覆盖的条件或引用，请补查后再做判断。',
  excerpts: '相关原文见引用，可打开查看适用条件和上下文。',
  insufficient: '现有文档依据不足，无法确认答案。请补充适用制度、操作环节或错误提示。',
  conflict: '引用中的规定可能冲突，请核对各自适用范围并向制度负责人确认，暂不据此判断。',
  unavailable: '文档来源暂不可用或版本已变化，请稍后重新查询。',
  budget: '输入额度无法容纳完整依据，请缩小问题范围后重试。',
}

// 仅比较文字相同、数值或许可方向不同的短句。不会以相关度裁决分歧。
function conflict(plan: SearchPlan, entries: ContextEntry[]) {
  const seen = new Map<string, { id: string; text: string; rule: string }>()
  for (const entry of entries) {
    for (const sentence of entry.text.split(/[。！？\n]/u)) {
      const text = sentence.trim()
      const claim = comparableClaim(text)
      if (!claim) {
        continue
      }
      const { key, rule } = claim
      const match = features(plan, {
        title: entry.citations[0]!.anchor.headingPath.join(' '),
        content: text,
      })
      if (
        !match.literal &&
        !match.words.length &&
        !match.pairs.length &&
        !(plan.codes.length && match.exact)
      ) {
        continue
      }
      const other = seen.get(key)
      if (other && other.id !== entry.id && other.rule !== rule) {
        return new Map([
          [other.id, other.text],
          [entry.id, text],
        ])
      }
      seen.set(key, { id: entry.id, text, rule })
    }
  }
  return undefined
}

// 摘录只定位到原文段落。保留整组列表、表格和紧邻的限制，不让模型生成引用或拼接条款。
function locate(plan: SearchPlan, entry: ContextEntry, disagreement?: string) {
  const citation = entry.citations[0]!
  const lines = entry.text.split('\n')
  const blocks: { first: number; last: number; score: number }[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.trim()) {
      continue
    }
    const first = i
    while (lines[i + 1]?.trim()) {
      i++
    }
    const content = lines.slice(first, i + 1).join('\n')
    const match = features(plan, { title: '', content })
    const score =
      (disagreement && content.includes(disagreement) ? 1000 : 0) +
      match.words.length * 2 +
      match.pairs.length +
      (match.literal ? 10 : 0) +
      (plan.codes.length && match.exact ? 20 : 0)
    if (!/^#+ [^\n]+$/.test(content)) {
      blocks.push({ first, last: i, score })
    }
  }
  const best = blocks.toSorted((a, b) => b.score - a.score)[0]
  // 命中段前后的条件和后果往往独立成段。短节完整展示，长节保留连续上下文。
  const index = best ? blocks.indexOf(best) : -1
  const previous = blocks[index - 1]
  const next = blocks[index + 1]
  const short = entry.text.length <= 600 || citation.anchor.headingPath.includes(plan.query)
  const first = (short ? blocks[0] : (previous ?? best))?.first ?? 0
  const last = (short ? blocks.at(-1) : (next ?? best))?.last ?? Math.max(0, lines.length - 1)
  const bound = entry.citations.length > 1 || !!citation.source
  const title = citation.anchor.headingPath.join(' / ')
  return {
    entry,
    match: features(plan, { title, content: lines.slice(first, last + 1).join('\n') }),
    source: {
      ref: citation.ref,
      revision: citation.revision,
      first: bound ? citation.anchor.startLine : first + citation.anchor.startLine,
      last: bound ? citation.anchor.endLine : last + citation.anchor.startLine,
    },
    score: (best?.score ?? 0) + (plan.words[0] && title.includes(plan.words[0]) ? 4 : 0),
  }
}

export function answerDocuments(plan: SearchPlan, view: ContextView) {
  const empty = (status: keyof typeof explanations) => ({
    status,
    personal: 'notChecked',
    sources: [],
  })
  if (view.degraded) {
    return empty('unavailable')
  }
  if (view.coverage.some((c) => c.result.status === 'gap' && c.result.reason === 'budget')) {
    return empty('budget')
  }
  if (!view.entries.length) {
    return empty('insufficient')
  }
  const disputed = conflict(plan, view.entries)
  const ranked = view.entries
    .map((e) => locate(plan, e, disputed?.get(e.id)))
    .sort((a, b) => b.score - a.score)
  // 主节已经逐词覆盖问题且标题含首个主题时，只给主节，避免把弱相关章节当作额外条件。
  const primary = ranked[0]!
  const standalone =
    plan.words.length > 0 &&
    primary.match.words.length === plan.words.length &&
    primary.match.title.includes(plan.words[0]!)
  const selected = disputed
    ? ranked.filter((r) => disputed.has(r.entry.id))
    : ranked.filter((r) => r.score > 0).slice(0, standalone ? 1 : 3)
  const covered = new Set(selected.flatMap((r) => r.match.words))
  if (
    !selected.length ||
    (!disputed &&
      !plan.codes.length &&
      !selected.some((r) => r.match.literal) &&
      covered.size < Math.ceil(plan.words.length * 0.7))
  ) {
    return empty('insufficient')
  }
  return {
    status: disputed
      ? 'conflict'
      : selected.some((r) => r.entry.citations.some((c) => c.source?.reviewRequired))
        ? 'review'
        : 'excerpts',
    personal: 'notChecked',
    sources: selected.map((r) => r.source),
  }
}

// 只把本轮引用交给前端。独立适配器允许记录键等原生定位，不能为它编造行号。
function answerAssessment(plan: SearchPlan, packet: ContextAssessment) {
  const empty = (status: keyof typeof explanations) => ({
    status,
    personal: 'notChecked',
    sources: [],
  })
  if (packet.status === 'stale' || packet.status === 'unavailable') {
    return empty('unavailable')
  }
  if (!packet.evidence.length) {
    return empty(packet.gaps.includes('budget') ? 'budget' : 'insufficient')
  }
  const disputed = new Set(
    packet.decisions.filter((d) => d.state === 'conflict').flatMap((d) => d.evidenceIds),
  )
  const native = (candidates: ContextAssessment['evidence']) =>
    candidates.slice(0, 3).map(({ item }) => ({
      mode: 'native' as const,
      ref: item.ref,
      revision: item.revision,
    }))
  if (packet.status === 'conflict') {
    return {
      status: 'conflict',
      personal: 'notChecked',
      sources: native(packet.evidence.filter(({ id }) => disputed.has(id))),
    }
  }
  if (packet.gaps.includes('review')) {
    return { status: 'review', personal: 'notChecked', sources: native(packet.evidence) }
  }
  // 每个结论优先保留一个引用。未命中、仅作背景或已经失效的材料不作为该结论的依据。
  const byId = new Map(packet.evidence.filter((e) => !e.background).map((e) => [e.id, e]))
  const selected = new Set<ContextAssessment['evidence'][number]>()
  for (const decision of packet.decisions) {
    const first = decision.evidenceIds.find((id) => byId.has(id))
    if (first) {
      selected.add(byId.get(first)!)
    }
  }
  const required = [...selected]
  if (!required.length) {
    return empty('insufficient')
  }
  const ids = new Set(packet.decisions.flatMap((d) => d.evidenceIds))
  const relevant = [...byId.values()].filter((e) => ids.has(e.id))
  const fallback = {
    status: packet.status === 'evidence' ? 'excerpts' : 'partial',
    personal: 'notChecked',
    sources: native(required),
  }
  if (
    relevant.some(
      ({ item }) =>
        item.ref.startsWith('external.') ||
        item.source !== 'document' ||
        item.locations.some((l) => !l.range || !l.headingPath),
    )
  ) {
    return fallback
  }
  const entries = relevant.map(({ id, item }): ContextEntry => ({
    id,
    text: item.text,
    basis: { kind: 'document', validFrom: item.validFrom, validTo: item.validTo },
    citations: item.locations.map((location) => ({
      ref: item.ref,
      revision: item.revision,
      location: location.label,
      precision: 'exact',
      source: location.source,
      anchor: {
        kind: 'span',
        headingPath: location.headingPath!,
        startLine: location.range!.first,
        endLine: location.range!.last,
        startOffset: location.range!.fromByte,
        endOffset: location.range!.toByte,
      },
    })),
  }))
  const result = answerDocuments(plan, {
    version: 1,
    runId: packet.runId,
    entries,
    coverage: [],
    degraded: false,
  })
  if (
    result.status !== 'conflict' &&
    required.some(({ item }) => !result.sources.some((s) => s.ref === item.ref))
  ) {
    return fallback
  }
  if (result.status === 'excerpts' && packet.status !== 'evidence') {
    return { ...result, status: 'partial' }
  }
  return result
}

const shape = ContextAssessmentInputSchema.shape
const phrase = z.string().trim().min(1).max(512)
export const documentShape = {
  query: shape.query.optional().describe('兼容旧调用。服务端始终保留用户原问和限制'),
  task: shape.task.optional(),
  purpose: z.enum(['find', 'compare', 'enumerate', 'statistics', 'diagnose', 'resume']).optional(),
  presentation: z.enum(['excerpts', 'summary']).optional().describe('主题归纳可用 summary'),
  coverage: z.enum(['relevant', 'all']).optional().describe('仅用户明确要求全量时用 all'),
  topic: phrase.optional().describe('原问中的主题原文'),
  aspects: shape.aspects.describe('原问中需分别核实的条件原文'),
  metric: phrase.optional(),
  region: phrase.optional(),
  period: phrase.optional(),
  unit: phrase.optional(),
  scale: z.int().min(0).max(8).optional(),
}
const goalSchema = z.strictObject(documentShape)
export type DocumentGoal = z.infer<typeof goalSchema>

const exportTopic = /导出|\bexports?\b/iu
const failure = /失败|报错|故障|根因|原因|\b(?:fail(?:ure|ed)?|error|cause)\b/iu
const particular =
  /刚才|刚刚|上次|这次|那次|本次|此次|这笔|那笔|我的|任务号|[a-f\d-]{36}|\b(?:my|last|this|that|previous)\b/iu
const resume =
  /查账|续办|(?:恢复|继续).{0,16}(?:任务|核查|办理|申请|流程|导出)|\bresume\b.{0,20}\b(?:task|job|export)\b/iu

// 对业务事实增加核验义务，不从“恢复出厂设置”“上次看的手册”推导续办或写入。
function taskFor(
  { text, skip, statistics, rows, summarize, all }: ReturnType<typeof documentConstraints>,
  suggested?: Request['task'],
): Request['task'] {
  if (skip) {
    return 'lookup'
  }
  if (statistics) {
    return 'statistics'
  }
  if (rows) {
    return 'enumerate'
  }
  if (summarize && all) {
    return 'summary'
  }
  if (resume.test(text) && !/如何|怎么|步骤|教程|\bhow\b/iu.test(text)) {
    return 'resume'
  }
  if (exportTopic.test(text) && (particular.test(text) || /资格|回执|查账/u.test(text))) {
    return 'explainExport'
  }
  if ((failure.test(text) && particular.test(text)) || /诊断|\bdiagnos/iu.test(text)) {
    return 'diagnose'
  }
  return suggested === 'multiHop' || /对比|比较|同时满足|分别|跨文档|关联|\bcompare\b/iu.test(text)
    ? 'multiHop'
    : 'lookup'
}

export function documentIntent(text: string, suggested?: Request['task']) {
  return taskFor(documentConstraints(text), suggested)
}

// 全量任务只接受可从用户原问完整还原的范围和口径。模型没有清单、筛选、精度或云端选项的写权限。
function inventoryRequest(query: string, task: Request['task']): Request | undefined {
  if (
    task === 'summary' &&
    /^(?:please\s+)?summari[sz]e\s+all\s+(?:the\s+)?(?:(?:visible|published)\s+)?documents[.?!]?$/iu.test(
      query,
    )
  ) {
    return { version: 2, task, query }
  }
  const command =
    /^(?:请|帮我|请帮我)?(?:统计|枚举|总结|归纳|概括|综述|概述|摘要|列出|逐行列出)(?:一下)?\s*(.*?)[。？！!?]?$/u.exec(
      query,
    )
  if (!command) {
    return
  }
  const scope =
    /^(?:集合\s*([0-9a-f-]{36})(?:\s*(?:中|的|内)?(?:全部|所有)(?:可见|已发布)?(?:资料|文档))?|(?:全部|所有)?(?:可见|已发布)?(?:资料|文档))\s*(?:中|的|内)?\s*/iu.exec(
      command[1]!,
    )
  const collectionIds = scope?.[1] ? [scope[1]] : undefined
  const rest = command[1]!.slice(scope?.[0].length ?? 0)
  const base = { version: 2 as const, query, task, ...(collectionIds && { collectionIds }) }
  if (task === 'summary') {
    const aspect = /^(?:全部|所有)?(例外(?:条件)?|豁免(?:条件)?)$/u.exec(rest)
    if (scope && aspect) {
      return { ...base, aspects: [aspect[1]!] }
    }
    return scope && !rest ? base : undefined
  }
  const clause =
    /^(?:([\p{L}\d_]{1,128})[=＝]([^，,的=＝\s]{1,512})的)?([^，,=＝\s]{1,128})[，,]\s*(.*)$/u.exec(
      rest,
    )
  if (!clause) {
    return
  }
  const [, key, equals, heading, options] = clause
  const filter = key && equals ? { column: key, equals } : undefined
  const stats = /^(.+?)(?:列)?(合计|求和|总计|平均值?|计数)$/u.exec(heading!)
  const column = task === 'statistics' ? stats?.[1] : heading
  if (
    !column ||
    (/的|集合|资料|文档|部门|去年|今年|[上下本这](?:年|月|周|季度)|[东西南北中]区|20\d\d年|仅限|[<>≤≥]/u.test(
      column,
    ) &&
      column !== '部门')
  ) {
    return
  }
  const common = { column, ...(filter && { filter }) }
  if (task === 'enumerate') {
    if (!/^(?:不去重|逐行|去重)$/u.test(options!)) {
      return
    }
    return {
      ...base,
      selection: { ...common, duplicates: options === '去重' ? 'distinct' : 'rows' },
    }
  }
  const format = /^单位\s*([^，,\s]{1,32})[，,]\s*保留\s*([0-8])\s*位小数$/u.exec(options!)
  if (!format || !stats) {
    return
  }
  const operation = stats[2] === '计数' ? 'count' : stats[2]!.startsWith('平均') ? 'average' : 'sum'
  return { ...base, measure: { ...common, operation, unit: format[1]!, scale: Number(format[2]) } }
}

const restriction =
  /排除|除外|以外|不(?:含|包括|要|查)|忽略|之外|除.+外|截至|截止|跨期|(?:去年|上季度|上月|20\d\d年).{0,8}(?:有效|适用|生效|版本)|\b(?:except|exclud\w*|without|as of|until|before|after)\b/iu
const limited = /仅(?:限|查|看|在|从|用|统计)?|只(?:查|看|在|从|用|统计)|\bonly\b/iu
const salesScope =
  /(?:华[东西南北中]|东[南北]|西[南北])区?(?:本|上|下|这|去年|今年|20\d\d年)(?:个?季度|月|年)?(?:的)?(?:销售额|营业额|营收|成交额)/u

function clarify(hint: keyof typeof guidance, retryable = false, query = '') {
  const aggregate = hint === 'missingSource' && salesScope.exec(query)?.[0]
  return {
    failure: {
      status: 'insufficient',
      personal: 'notChecked',
      sources: [],
      hint,
      ...(aggregate && { aggregate }),
      ...(retryable && { retryable: true }),
    },
  }
}

// 结构化建议仅能补充原问中的检索短语。清单、筛选、时点和计算口径须由原问完整还原。
export function prepareDocuments(input: DocumentGoal, intent?: string) {
  const parsed = goalSchema.safeParse(input)
  if (!parsed.success) {
    return clarify('invalidGoal', true)
  }
  const goal = parsed.data
  const query = (intent ?? goal.query ?? '').trim()
  if (!query || query.length > 4096) {
    return clarify('missingQuery', intent === undefined)
  }
  const constraints = documentConstraints(query)
  const { text, skip, all, summarize } = constraints
  if (skip) {
    return clarify('skipped')
  }
  const task = taskFor(constraints, goal.purpose === 'compare' ? 'multiHop' : goal.task)
  const global = task === 'summary' || task === 'statistics' || task === 'enumerate'
  const scopes = [
    ...query.matchAll(
      /(?:集合|知识库(?!中|里|的|查|找|检索|搜索)|\bcollection\b)\s*([a-f\d-]*)/giu,
    ),
  ]
  const scope = scopes[0]?.[1]
  if (
    restriction.test(query) ||
    limited.test(query.replace(/(?:仅|只)(?:查|看|在|从|用)?(?:资料)?集合\s*[a-f\d-]{36}/iu, '')) ||
    /(?:[一二三四五六七八九十\d]+|指定|某个)集合/u.test(query) ||
    (scopes.length &&
      (!scope || scopes.length !== 1 || (query.match(/[a-f\d-]{36}/giu)?.length ?? 0) !== 1)) ||
    (!all && /(?:总结|归纳|概括)[\p{L}]{1,24}(?:部|组)(?:的)?(?:资料|文档)/u.test(query))
  ) {
    return clarify('scope')
  }
  if (global) {
    const request = ContextAssessmentInputSchema.safeParse(inventoryRequest(query, task)).data
    if (request) {
      if (
        (goal.metric && goal.metric !== request.measure?.column) ||
        (goal.unit && goal.unit !== request.measure?.unit) ||
        (goal.scale !== undefined && goal.scale !== request.measure?.scale) ||
        [goal.region, goal.period].some(
          (value) => value && value !== request.measure?.filter?.equals,
        )
      ) {
        return clarify('invalidGoal', true)
      }
      return { request }
    }
    if (task === 'statistics') {
      return /销售额|营业额|营收|成交额|\bsales\b/iu.test(text)
        ? clarify('missingSource', false, query)
        : clarify('measure')
    }
    return clarify(task === 'enumerate' ? 'selection' : 'scope')
  }
  if (all) {
    return clarify('scope')
  }
  if (
    goal.coverage === 'all' ||
    goal.task === 'statistics' ||
    goal.task === 'enumerate' ||
    (goal.task === 'summary' && !summarize) ||
    goal.purpose === 'statistics' ||
    goal.purpose === 'enumerate' ||
    goal.metric ||
    goal.region ||
    goal.period ||
    goal.unit ||
    goal.scale !== undefined
  ) {
    return clarify('unconfirmedCoverage', true)
  }
  const aspects = [...new Set([...(goal.topic ? [goal.topic] : []), ...(goal.aspects ?? [])])]
  if (aspects.length > 4 || aspects.some((part) => !query.includes(part))) {
    return clarify('invalidAspect', true)
  }
  const request = ContextAssessmentInputSchema.safeParse({
    version: 2,
    query,
    task,
    ...(scope && { collectionIds: [scope] }),
    ...(aspects.length && { aspects }),
  }).data
  return request ? { request } : clarify('scope')
}

export function documentRequest(goal: DocumentGoal, intent?: string): Request | undefined {
  const prepared = prepareDocuments(goal, intent)
  return 'request' in prepared ? prepared.request : undefined
}

const guidance = {
  invalidGoal: '建议的参数与原问不一致。请确认要核对的条件。',
  missingQuery: '请用一句话说明要查的内容。',
  unconfirmedCoverage: '原问未确认全量核对。需要查相关段落，还是清点全部可见文档？',
  invalidAspect: '请用原问中的词语标出要查的主题或条件，最多四项。',
  skipped: '本次没有查询文档。',
  scope: '目前无法准确限定资料范围。请指定要查的资料集合，或确认查全部可见文档。',
  missingSource: '目前没有可核实的销售数据源。应以哪份销售明细为准？',
  measure: '请确认要统计的列、计算方式、单位和精度。例如“统计金额合计，单位元，保留2位小数”。',
  selection: '请指定明细列和去重方式。例如“枚举区域，不去重”。',
  incompatible: '清单中的表格、字段或单位和请求不匹配。请确认要使用哪份明细表。',
  changed: '资料版本或适用范围已变化，请重新核验。',
  disputed: '存在否定依据，不能按满足条件处理。',
  pending: '已找到相关原文，部分条件仍缺少依据。请按引用核对适用范围。',
  ambiguous: '有多份可能适用的资料。请确认要查的版本。',
  missingReference: '已找到相关原文，尚缺条款引用的材料。请补充对应附件或细则。',
  business: '续办前需要先核对原任务和当前状态。',
  scan: '已核对本次可见清单。可展开复核结果和逐项依据。',
  incomplete: '目前无法核实完整清单或全部条件，不能据此给出总数、完整列表或全局结论。',
  batch: '当前批次仍有未核对项，可继续清点。完成前不能给出全量结论。',
}

const followUp = {
  topic: '所列内容为相关原文，未生成综合摘要。',
  history: '仅凭文档检索无法确定你上次看过哪份手册。请提供标题或关键词。',
  collection: '本次范围是指定集合中当前可见的已发布资料。',
  visible: '本次范围是当前可见的已发布资料。',
  eligibility: '个人资格尚未核验。请结合你的实际情况和当前申请权限核对。',
  draft: applicationDraft,
  possible: '手册中的原因仅供排查，不能据此判定某一次故障。',
  incident: '要确认这次故障的原因，还需核对该任务的状态和错误提示。',
  export: '本次导出的资格或结果仍需单独核对。',
}

function additionalNeeds(request: Pick<Request, 'task' | 'query'>, goal?: DocumentGoal) {
  const { text, summarize, draft } = documentConstraints(request.query)
  const items: (keyof typeof followUp)[] = []
  if (request.task === 'lookup' || request.task === 'multiHop') {
    if (summarize || goal?.presentation === 'summary') {
      items.push('topic')
    }
    if (failure.test(text)) {
      items.push('possible')
    }
    if (/上次(?:看|读|查阅|打开)过?的(?:文档|资料|手册)/u.test(text)) {
      items.push('history')
    }
  }
  if (request.task === 'diagnose' || request.task === 'explainExport') {
    items.push(failure.test(text) || request.task === 'diagnose' ? 'incident' : 'export')
  }
  if (
    /我(?:本人)?(?:有无|有没有|能否|能不能|是否|可以|能|符合|有资格)|我的资格|\b(?:can i apply|am i eligible)\b/iu.test(
      text,
    )
  ) {
    items.push('eligibility')
  }
  if (draft) {
    items.push('draft')
  }
  return items
}

export function documentFallback(
  intent: string,
  status: 'budget' | 'unavailable',
  changed = false,
) {
  const items = additionalNeeds({ task: documentIntent(intent), query: intent }).filter(
    (name) => name !== 'topic' && name !== 'possible',
  )
  return {
    status,
    personal: 'notChecked',
    sources: [],
    ...(changed && { hint: 'changed' }),
    ...(items.length && { notes: items }),
  }
}

const resultSchema = z.object({
  status: z.string(),
  hint: z.string().optional(),
  aggregate: z.string().max(40).optional(),
  notes: z.array(z.string()).optional(),
  inventory: z
    .object({ processed: z.int().nonnegative(), visible: z.int().nonnegative() })
    .optional(),
})
const statuses = new Map(Object.entries(explanations))
const hints = new Map(Object.entries(guidance))
const notes = new Map(Object.entries(followUp))

// 只从服务端状态码选取固定文案。正文留在前端按引用重新核权读取，不从模型重建或拼接。
export function renderDocumentAnswer(result: unknown) {
  const answer = resultSchema.safeParse(result).data
  if (!answer || !statuses.has(answer.status)) {
    return explanations.unavailable
  }
  const { hint, aggregate, inventory } = answer
  const parts = [hints.get(hint ?? '') ?? statuses.get(answer.status)!]
  if (hint === 'missingSource' && aggregate && salesScope.exec(aggregate)?.[0] === aggregate) {
    parts.unshift('待统计的口径为' + aggregate + '。')
  }
  if (inventory && (hint === 'batch' || hint === 'incomplete' || hint === 'scan')) {
    parts.unshift('已核对 ' + inventory.processed + ' / ' + inventory.visible + ' 个资料片段。')
  }
  for (const name of answer.notes ?? []) {
    const note = notes.get(name)
    if (note && !parts.includes(note)) {
      parts.push(note)
    }
  }
  return parts.join('\n\n')
}

/** 业务裁决、全量核验和普通摘录分开。原文与行级计算只通过用户主动复核的本地入口交付。 */
export function documentAnswer(request: Request, packet: ContextAssessment, goal?: DocumentGoal) {
  const global = !!packet.inventory || ['enumerate', 'summary', 'statistics'].includes(request.task)
  const answer = global
    ? { status: 'partial', sources: [] }
    : answerAssessment(planSearch(request.query), packet)
  const visible = new Set(answer.sources.map((s) => s.ref))
  const covered =
    global ||
    packet.decisions.every((d) =>
      d.evidenceIds.some((id) =>
        packet.evidence.some((e) => e.id === id && visible.has(e.item.ref)),
      ),
    )
  const stale = packet.status === 'stale' || packet.gaps.includes('sourceChanged')
  const conflict =
    packet.status === 'conflict' || packet.decisions.some((d) => d.state === 'conflict')
  const refuted = packet.decisions.some((d) => d.state === 'refuted')
  const complete =
    covered &&
    !packet.blocked &&
    packet.status === 'evidence' &&
    !packet.gaps.length &&
    packet.decisions.length > 0 &&
    packet.decisions.every((d) => !d.blocked && d.state === 'supported') &&
    (!global ||
      (packet.inventory?.complete &&
        (request.task !== 'statistics' || packet.calculation) &&
        (request.task !== 'enumerate' || packet.enumeration)))
  const status =
    stale || packet.status === 'unavailable'
      ? 'unavailable'
      : conflict
        ? 'conflict'
        : global
          ? complete
            ? 'excerpts'
            : 'partial'
          : !complete && answer.status === 'excerpts'
            ? 'partial'
            : answer.status
  function guidanceForResult(): keyof typeof guidance | undefined {
    if (stale) {
      return 'changed'
    }
    if (
      status === 'conflict' ||
      status === 'unavailable' ||
      status === 'review' ||
      status === 'budget'
    ) {
      return
    }
    if (refuted) {
      return 'disputed'
    }
    if (global) {
      if (packet.gaps.includes('incompatible')) {
        return 'incompatible'
      }
      return complete ? 'scan' : packet.continuation ? 'batch' : 'incomplete'
    }
    if (request.task === 'resume') {
      return 'business'
    }
    if (packet.gaps.includes('ambiguous')) {
      return 'ambiguous'
    }
    if (packet.gaps.includes('missingReference') && answer.sources.length) {
      return 'missingReference'
    }
    return !complete && answer.sources.length ? 'pending' : undefined
  }
  const hint = guidanceForResult()
  const items = additionalNeeds(request, goal).filter((item) =>
    item === 'topic' || item === 'possible' ? !stale && answer.sources.length > 0 : true,
  )
  if (global && packet.inventory && !stale && status !== 'unavailable') {
    items.unshift(request.collectionIds ? 'collection' : 'visible')
    if (request.task === 'summary' && packet.inventory.complete && packet.inventory.processed) {
      items.push('topic')
    }
  }
  return {
    status,
    personal: 'notChecked',
    ...(items.length && { notes: items }),
    ...(hint && { hint }),
    sources: stale || global ? [] : answer.sources,
    ...(global &&
      !stale &&
      packet.inventory && {
        inventory: packet.inventory,
        review: {
          ...request,
          previousGeneration: packet.generation,
          ...(packet.continuation && { cursor: packet.continuation }),
        },
      }),
  }
}
