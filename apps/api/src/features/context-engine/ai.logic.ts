import { comparableClaim } from '#shared/context-engine/claims'
import {
  ContextAssessmentInputSchema,
  type ContextAssessmentInput as Request,
  type ContextAssessment,
  type ContextEntry,
  type ContextView,
} from '@verluma/contract'

import { features, planSearch, type SearchPlan } from './logic.ts'

export const explanations = {
  review: '原文含需人工核对的识别结果，请按位置与原件逐项复核，不据此做决定。',
  partial: '以下是当前可核实的摘录，仍有未覆盖的条件或引用，请补查后再做判断。',
  excerpts: '请按引用中的适用条件和办理步骤逐项核对。摘录只说明文档规定，不能单凭它判定具体原因。',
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
  if (
    packet.evidence.some(
      ({ item }) =>
        item.ref.startsWith('external.') ||
        item.source !== 'document' ||
        item.locations.some((l) => !l.range || !l.headingPath),
    )
  ) {
    return {
      status: packet.status === 'evidence' ? 'excerpts' : 'partial',
      personal: 'notChecked',
      sources: native(packet.evidence),
    }
  }
  const entries = packet.evidence.map(({ id, item }): ContextEntry => ({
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
  if (result.status === 'excerpts' && packet.status !== 'evidence') {
    return { ...result, status: 'partial' }
  }
  return result
}

export type DocumentGoal = Pick<Request, 'query' | 'aspects'> & { task?: Request['task'] }

/** 先看原问。统计和清点不能因模型建议 lookup 而退回 Top-K。 */
export function documentIntent(text: string, suggested?: Request['task']): Request['task'] {
  if (/统计|求和|平均值?|合计|计数|总计|\b(?:sum|average|count|statistics)\b/i.test(text)) {
    return 'statistics'
  }
  if (/枚举|逐行|逐项列|列[出举](?:全部|所有)|去重|\benumerate\b/iu.test(text)) {
    return 'enumerate'
  }
  if (/总结|综述|概[括述]|摘要|归纳|\bsummari[sz]e\b/iu.test(text)) {
    return 'summary'
  }
  if (/恢复|续办|上次|查账|回执|未明|\bresume\b/iu.test(text)) {
    return 'resume'
  }
  if (/导出|\bexport\b/iu.test(text)) {
    return 'explainExport'
  }
  if (/诊断|失败|报错|故障|为什么|原因|\bdiagnos/iu.test(text)) {
    return 'diagnose'
  }
  if (/对比|比较|同时满足|例外|豁免|分别|跨文档|关联|\bcompare\b/iu.test(text)) {
    return 'multiHop'
  }
  return suggested ?? 'lookup'
}

// 全量任务只接受可从用户原问完整还原的范围和口径。模型没有清单、筛选、精度或云端选项的写权限。
function inventoryRequest(query: string, task: Request['task']): Request | undefined {
  const command =
    /^(?:请|帮我|请帮我)?(?:统计|枚举|总结|归纳|概括|综述|概述|摘要|列出|逐行列出)\s*(.*?)[。？！!?]?$/u.exec(
      query,
    )
  if (!command) {
    return
  }
  const scope =
    /^(?:集合\s*([0-9a-f-]{36})|(?:全部|所有)?(?:可见|已发布)?(?:资料|文档))\s*(?:中|的|内)?\s*/iu.exec(
      command[1]!,
    )
  const collectionIds = scope?.[1] ? [scope[1]] : undefined
  const rest = command[1]!.slice(scope?.[0].length ?? 0)
  const base = { version: 2 as const, query, task, ...(collectionIds && { collectionIds }) }
  if (task === 'summary') {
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
    (/的|集合|资料|文档|部门|去年|今年|仅限|[<>≤≥]/u.test(column) && column !== '部门')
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

export function documentRequest(goal: DocumentGoal, intent = goal.query): Request | undefined {
  const query = intent.trim()
  if (!query || query.length > 4096) {
    return
  }
  const task = documentIntent(query, goal.task)
  if (task === 'statistics' || task === 'enumerate' || task === 'summary') {
    if (documentIntent(query) !== task) {
      return
    }
    const request = inventoryRequest(query, task)
    return request && ContextAssessmentInputSchema.safeParse(request).data
  }
  // 只有单一、正向、完整的集合标识可以直接下推。命名范围或排除集必须先澄清。
  const scopes = [...query.matchAll(/(?:集合|知识库|\bcollection\b)\s*([a-f0-9-]*)/giu)]
  const scope = scopes[0]?.[1]
  if (
    scopes.length &&
    (!scope ||
      scopes.length !== 1 ||
      /排除|除外|以外|不(?:含|包括|要|查)|忽略|之外|除.+外|except|exclude/iu.test(query) ||
      (query.match(/[a-f0-9-]{36}/giu)?.length ?? 0) !== 1)
  ) {
    return
  }
  const aspects = goal.aspects?.filter((part) => query.includes(part))
  return ContextAssessmentInputSchema.safeParse({
    version: 2,
    query,
    task,
    ...(scope && { collectionIds: [scope] }),
    ...(aspects?.length && { aspects }),
  }).data
}

export const guidance = {
  clarify:
    '请明确资料范围和需要核对的条件。例如“统计部门=研发的金额合计，单位元，保留2位小数”“枚举姓名，不去重”或“总结全部可见资料”。可在动词后指定集合 ID。',
  changed: '资料版本或适用范围已变化，请重新核验。',
  disputed: '存在否定依据，不能按满足条件处理。',
  pending: '仍有待核实的条件，请先核对引用及缺口。',
  business: '制度不能证明当前权限或执行结果，请以实时业务核验和操作回执为准。',
  scan: '已核对本次可见清单。可展开复核结果和逐项依据。',
  incomplete: '清单尚未核对完整，不能据此给出总数、完整列表或全局结论。',
  batch: '当前批次仍有未核对项，可继续清点。完成前不能给出全量结论。',
}

/** 业务裁决、全量核验和普通摘录分开。原文与行级计算只通过用户主动复核的本地入口交付。 */
export function documentAnswer(request: Request, packet: ContextAssessment) {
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
  const hint = stale
    ? 'changed'
    : conflict ||
        packet.status === 'unavailable' ||
        answer.status === 'budget' ||
        answer.status === 'review'
      ? undefined
      : refuted
        ? 'disputed'
        : global
          ? complete
            ? 'scan'
            : packet.continuation
              ? 'batch'
              : 'incomplete'
          : packet.next === 'readBusinessState'
            ? 'business'
            : packet.next === 'clarify'
              ? 'clarify'
              : !complete
                ? 'pending'
                : undefined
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
  return {
    status,
    personal: 'notChecked',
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
