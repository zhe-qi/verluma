import { hash } from 'node:crypto'

import { stringify } from 'safe-stable-stringify'

import {
  ContextSourceMapSchema,
  type ContextFileFormat,
  type ContextSourceMap,
} from '@verluma/contract'

/** 与数据库 context_span_text 保持一致。末尾换行归前一行。 */
export function lineCount(body: string) {
  let count = 1
  for (let i = 0; i < body.length - 1; i++) {
    if (body[i] === '\n') {
      count++
    }
  }
  return count
}

export function checkedSource(format: ContextFileFormat, body: string, source: unknown) {
  if (
    typeof body !== 'string' ||
    !body.trim() ||
    !body.isWellFormed() ||
    body.includes('\0') ||
    Buffer.byteLength(body) > 16 * 1024 * 1024
  ) {
    throw new Error('文件正文无效或超限')
  }
  const lines = lineCount(body)
  const map = ContextSourceMapSchema.safeParse(source)
  if (
    lines > 500_000 ||
    !map.success ||
    map.data.format !== format ||
    map.data.regions.at(-1)!.lastLine !== lines
  ) {
    throw new Error('文件正文与原件定位不一致')
  }
  return { body, sourceMap: map.data }
}

export const fileSplitterVersion = 'structure-v4'
type FileVersion = 'structure-v3' | typeof fileSplitterVersion
const versions = ['structure-v1', 'structure-v2', 'structure-v3', fileSplitterVersion]

// 重建只需旧指纹，无须把原件读取权限交给提交者。Worker 仍用原件、正文和映射独立重算。
export function upgradeFileSpec(
  {
    parserVersion,
    splitterVersion,
    configSha256,
  }: {
    parserVersion: string
    splitterVersion: string
    configSha256: string
  },
  target: FileVersion = fileSplitterVersion,
) {
  // 逐代派生，恢复排队中的 v3 任务时仍校验原指纹。未知协议不能自动升级。
  const from = versions.indexOf(splitterVersion)
  if (from >= 0) {
    for (const next of versions.slice(from + 1, versions.indexOf(target) + 1)) {
      configSha256 = hash('sha256', JSON.stringify([configSha256, next]))
      splitterVersion = next
    }
  }
  return { parserVersion, splitterVersion, configSha256 }
}

export function fileBuild(
  title: string,
  body: string,
  sourceMap: ContextSourceMap,
  sourceSha256: string,
  version: FileVersion = fileSplitterVersion,
) {
  if (!/^[0-9a-f]{64}$/.test(sourceSha256)) {
    throw new Error('原件摘要无效')
  }
  const checked = checkedSource(sourceMap.format, body, sourceMap)
  const parseSha256 = hash('sha256', body)
  // 固定初版编码，兼容已入库的 JSONB 键序及初版摘要。新提交与旧修订重建共用版本派生规则。
  const configSha256 = hash(
    'sha256',
    stringify([title, sourceSha256, parseSha256, checked.sourceMap, 'structure-v1']),
  )
  return {
    parseSha256,
    ...upgradeFileSpec(
      {
        parserVersion: checked.sourceMap.parserVersion,
        splitterVersion: 'structure-v1',
        configSha256,
      },
      version,
    ),
  } as const
}

interface Range {
  first: number
  last: number
}

interface Section {
  first: number
  path: string[]
  required: Range[]
}

interface Indentation {
  indent: number
  isList: boolean
}

interface Continuation extends Indentation {
  span: Range
  kind: 'note' | 'scope' | 'block'
  scopeDepth?: number
}

const headingNumber = /^[一二三四五六七八九十0-9.、 （）()]+/u
const exception =
  /^(?:例外|特例|限制|除外|补充|注意|前提|条件|附注|特殊|豁免|禁止|但书|exceptions?\b|limitations?\b)/iu
const note =
  /^(?:\*(?!\*)|[†‡¹²³]|\[\^[^\]\n]+\]:|注[：:0-9]|备注|附注|单位[：:]|适用范围|除非|仅限|但是|不得|禁止|不含|不包括|不适用|例外|除外|限制|前提|条件|豁免|notes?:|units?:|except\b)/iu
const scopeNote =
  /^(?:适用范围|生效日期|适用对象|仅适用|仅限|前提条件|scope:|effective date:|applies to:)/iu
const scopeLabel =
  /^(?:适用范围|范围|生效日期|适用对象|前提条件|scope|effective date|applies to)(?:\s*[:：]|$)/iu
const noteLabel = /^(?:例外|除外|限制|前提|条件|豁免|注|备注|附注|notes?)\s*[:：]$/iu
const inlineBody = /[:：]\s*\S/u
const listMarker = /^(?:[-+*]|\d{1,9}[.)、])[ \t]+/u

// 只在判断语义时去掉列表符号和行首强调。定位及交付始终使用原文。
function markdownLabel(line: string, isHeading: boolean) {
  const plain = line.replace(listMarker, '').replace(/^(\*{1,3}|_{1,3})(.+?)\1/u, '$2')
  // 编号可能和标题一起加粗，也可能位于强调标记之外。
  return isHeading ? plain.replace(headingNumber, '') : plain
}

// Markdown 的制表符补到下一个四列边界，不能直接按字符数比较层级。
function indentation(raw: string) {
  let columns = 0
  for (const char of raw) {
    if (char === ' ') {
      columns++
    } else if (char === '\t') {
      columns += 4 - (columns % 4)
    } else {
      break
    }
  }
  return columns
}

function endsContinuation(
  owner: Continuation,
  line: Indentation,
  declaration: boolean,
  explicitNote: boolean,
) {
  if (owner.scopeDepth || line.indent > owner.indent) {
    return false
  }
  if (declaration || !owner.isList) {
    return declaration
  }
  // 同级普通项不能填补空标签。已写全的范围后可以再列出明确的限制。
  return line.indent < owner.indent || (line.isList && !(owner.kind === 'scope' && explicitNote))
}

// 只用作者给出的标题和位置构建路径。电子表格、幻灯片的边界优先于标题。
// 不把围栏里的伪标题当章节，也不把限定条件和例外从所属条款拆走。
function structure(title: string, lines: string[], map: ContextSourceMap) {
  const sections: Section[] = []
  let current: Section = { first: 1, path: [title], required: [] }
  let scope = ''
  let fence = ''
  let haveContent = false
  let inTable = false
  let exceptionBlock: { depth: number; span: Range } | undefined
  let continuation: Continuation | undefined
  let needsBody = false
  let reviewRequired = map.reviewRequired
  const levels: { depth: number; label: string; line: number; scope: Range[] }[] = []
  const preamble: Range[] = []
  function boundary(first: number, path: string[], required: Range[]) {
    reviewRequired ||= needsBody
    needsBody = false
    continuation = undefined
    if (exceptionBlock) {
      exceptionBlock.span.last = first - 1
      exceptionBlock = undefined
    }
    if (haveContent && first > current.first) {
      if (sections.length >= 16_383) {
        throw new Error('结构片段数量超限')
      }
      sections.push(current)
      current = { first, path, required }
    } else {
      current.path = path
      current.required.push(...required)
    }
    inTable = false
    haveContent = false
  }
  function inherit(
    owner: Range[],
    first: number,
    last: number,
    block: boolean,
    layout: Indentation,
    scopeDepth = 0,
  ) {
    let span = owner.at(-1)
    if (span && span.last + 1 === first) {
      span.last = last
    } else {
      if (owner.length >= 32) {
        throw new Error('适用范围过于分散')
      }
      span = { first, last }
      owner.push(span)
      current.required.push(span)
    }
    continuation = { span, kind: block ? 'block' : 'scope', scopeDepth, ...layout }
    haveContent = true
    needsBody = block
  }
  function startException(first: number, depth: number, label: string) {
    continuation = undefined
    if (!exceptionBlock || depth <= exceptionBlock.depth) {
      reviewRequired ||= needsBody
    }
    if (!exceptionBlock || depth < exceptionBlock.depth) {
      if (exceptionBlock) {
        exceptionBlock.span.last = first - 1
      }
      // 章末例外也约束已切出的子节。各节共用同一范围，闭合时一起更新终点。
      const owner = levels.findLast((level) => level.depth <= depth)
      if (!owner && levels.length) {
        reviewRequired = true
      }
      const span = { first, last: lines.length }
      let start = current.first
      for (let j = sections.length - 1; owner && start > owner.line && j >= 0; j--) {
        const section = sections[j]!
        section.required.push(span)
        start = section.first
      }
      current.required.push(span)
      exceptionBlock = { depth, span }
    }
    needsBody = !inlineBody.test(label)
  }
  for (const region of map.regions) {
    const textual = region.kind === 'text'
    const scopeName =
      region.kind === 'cells'
        ? region.sheet
        : region.kind === 'slide'
          ? '幻灯片 ' + region.slide
          : ''
    if (scopeName !== scope) {
      scope = scopeName
      levels.length = 0
      haveContent = true
      boundary(region.firstLine, [title, scope], [])
    }
    for (let i = region.firstLine; i <= region.lastLine; i++) {
      const last = textual ? i : region.lastLine
      const raw = i === 1 ? lines[0]!.replace(/^\uFEFF/, '') : lines[i - 1]!
      const line = raw.trim()
      if (map.format === 'md') {
        const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(raw)?.[1]
        if (fence || marker) {
          if (!fence) {
            fence = marker!
          } else if (marker?.startsWith(fence) && line === marker) {
            fence = ''
          }
          haveContent = true
          continue
        }
      }
      const atx = map.format === 'md' ? /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(raw) : null
      const isList = listMarker.test(line)
      const layout = { isList, indent: indentation(raw) }
      const underline =
        map.format === 'md' && line && !atx && !isList && !/^ {4}/.test(raw)
          ? /^ {0,3}(=+|-+)[ \t]*\r?$/.exec(lines[i] ?? '')
          : null
      const chapter = textual && /^第[零一二三四五六七八九十百千万0-9]+[章节条][\s、.]/u.exec(line)
      const depth = atx
        ? atx[1]!.length
        : underline
          ? underline[1]![0] === '='
            ? 1
            : 2
          : chapter
            ? chapter[0].includes('章')
              ? 1
              : chapter[0].includes('节')
                ? 2
                : 3
            : region.role === 'heading'
              ? (region.depth ?? 1)
              : 0
      const label = atx ? atx[2]!.trim() : line
      const heading = depth
        ? (chapter ? label.slice(chapter[0].length) : label).replace(headingNumber, '')
        : label
      const content =
        map.format === 'md'
          ? markdownLabel(atx ? heading.replace(/[ \t]+#+$/u, '') : heading, !!depth)
          : heading.replace(listMarker, '')
      const declaration = scopeLabel.exec(content)
      const bareScope = declaration?.[0] === content
      const isException = depth && !declaration && exception.test(content)
      const explicitNote = note.test(content)
      if (!depth && line && !/^[-=*_]+$/.test(line)) {
        if (continuation && endsContinuation(continuation, layout, !!declaration, explicitNote)) {
          reviewRequired ||= needsBody
          continuation = undefined
        }
        needsBody = false
      }
      // 行内声明的范围层级为 0。紧跟范围的例外与范围共同继承，到同级普通标题为止。
      if (isException && continuation?.scopeDepth === 0) {
        continuation.scopeDepth = depth
      }
      if (
        continuation?.scopeDepth &&
        (!depth ||
          depth > continuation.scopeDepth ||
          (isException && depth === continuation.scopeDepth))
      ) {
        if (isException) {
          if (depth === continuation.scopeDepth) {
            reviewRequired ||= needsBody
          }
          needsBody = !inlineBody.test(content)
        }
        continuation.span.last = last
        haveContent ||= !!line
      } else if (
        depth &&
        label &&
        label.length <= 240 &&
        !isException &&
        (!exceptionBlock || depth <= exceptionBlock.depth)
      ) {
        while (levels.length && levels.at(-1)!.depth >= depth) {
          levels.pop()
        }
        const owner = levels.at(-1)?.scope ?? preamble
        levels.push({ depth, label, line: i, scope: [] })
        const path = [...new Set([title, ...(scope ? [scope] : []), ...levels.map((l) => l.label)])]
        boundary(i, path, [
          ...preamble,
          ...levels.flatMap((l) => [{ first: l.line, last: l.line }, ...l.scope]),
        ])
        if (!scope && declaration) {
          inherit(owner, i, last, bareScope, layout, depth)
        }
      } else {
        haveContent ||= !!line || last > i
        const table = region.role === 'table' || (map.format === 'md' && line.includes('|'))
        if (isException) {
          startException(i, depth, content)
        } else if (!exceptionBlock && line) {
          const adjacent = continuation && continuation.span.last + 1 === i
          const paragraph =
            textual ||
            (region.kind === 'paragraph' && (!region.role || region.role === 'paragraph'))
          // 空标签等待整组正文。已有值的声明只继承续段、缩进子项和明确的附注，
          // 不因紧跟普通列表就把余下整份清单都变成必要条件。
          if (
            continuation &&
            !scope &&
            (layout.indent > continuation.indent ||
              continuation.kind === 'block' ||
              (continuation.kind === 'scope' &&
                !table &&
                ((adjacent && paragraph && !isList) || explicitNote)))
          ) {
            continuation.span.last = last
            if (noteLabel.test(content)) {
              continuation.kind = 'block'
              needsBody = true
            }
          } else if (!table && !scope && (declaration || (!isList && scopeNote.test(content)))) {
            inherit(levels.at(-1)?.scope ?? preamble, i, last, bareScope, layout)
          } else {
            continuation = undefined
            if (
              (table && !inTable) ||
              region.role === 'footnote' ||
              region.role === 'caption' ||
              explicitNote
            ) {
              const span = { first: i, last }
              current.required.push(span)
              if (!table && !scope) {
                needsBody = noteLabel.test(content)
                continuation = { span, kind: needsBody ? 'block' : 'note', ...layout }
              }
            }
          }
        }
        inTable = table
      }
      i = underline ? last + 1 : last
    }
  }
  sections.push(current)
  return { sections, reviewRequired: reviewRequired || needsBody }
}

// 入库前固化复核标志。空的例外或范围标题只有位置，没有可供核验的限制内容。
export function reviewFileStructure(body: string, map: ContextSourceMap) {
  if (map.reviewRequired || map.format === 'csv' || map.format === 'xlsx') {
    return map
  }
  // 旧解析可能漏掉印章或受控段落。新接入时固化复核，重切不能弥补原件解析缺失。
  return /^local-(?:pdf|docx)-v[12]$/u.test(map.parserVersion) ||
    structure('', body.split('\n'), map).reviewRequired
    ? { ...map, reviewRequired: true }
    : map
}

function merge(ranges: Range[]) {
  const merged: Range[] = []
  for (const row of ranges.sort((a, b) => a.first - b.first)) {
    const prev = merged.at(-1)
    if (prev && row.first <= prev.last + 1) {
      prev.last = Math.max(prev.last, row.last)
    } else {
      merged.push({ ...row })
    }
  }
  return merged
}

function lineAt(starts: number[], offset: number) {
  let low = 0
  let high = starts.length - 1
  while (low + 1 < high) {
    const middle = (low + high) >>> 1
    if (starts[middle]! <= offset) {
      low = middle
    } else {
      high = middle
    }
  }
  return low + 1
}

function span(starts: number[], first: number, end: number) {
  return {
    start_offset: first,
    end_offset: end,
    start_line: lineAt(starts, first),
    end_line: lineAt(starts, end - 1),
  }
}

type Span = ReturnType<typeof span>
interface FilePart {
  unit: { anchor: Span; exceptions: Span[]; heading_path: string[] }
  chunk: { ordinal: number; anchor: Span; content: string }
}

// 单个 LF 可能只是折行。段落、标题、新列表项和独立的超长编号仍有自己的边界。
function softWrap(line: string, next: string, target: number) {
  const current = line.trim()
  const following = next.trim()
  const heading = /^(?:#{1,6}[ \t]|(\*{1,3}|_{1,3}).+?\1)/u
  const token = /^[A-Za-z0-9_./:-]+$/u
  return (
    !!current &&
    !!following &&
    !/[。！？；!?]$/u.test(current) &&
    !heading.test(current) &&
    !heading.test(following) &&
    !listMarker.test(following) &&
    !(listMarker.test(current) && indentation(next) <= indentation(line)) &&
    !current.includes('|') &&
    !following.includes('|') &&
    !(current.length > target && token.test(current)) &&
    !(following.length > target && token.test(following))
  )
}

// 同系列行首编号密集出现才视作流水。普通换行、表格和代码仍按原结构处理。
const rowPrefix = /^\[?([a-zA-Z]{1,16}[._-])\d{2,12}\]?[ \t　]+\S/u
function sectionProfile(lines: string[], first: number, after: number) {
  let prefix: string | undefined
  let rows = 0
  let paragraphs = 0
  for (let i = first - 1; i < after - 1; i++) {
    const line = lines[i]!
    if (/^ {0,3}(?:\x60{3,}|~~~)|\|/u.test(line)) {
      return undefined
    }
    const key = rowPrefix.exec(line)?.[1]
    if (key) {
      prefix ??= key
      rows += Number(prefix === key)
    }
    if (listMarker.test(line) || /[。！？!?]\s*$/u.test(line)) {
      paragraphs++
    }
  }
  if (rows >= 8 && rows * 4 >= (after - first) * 3) {
    return { prefix }
  }
  return paragraphs >= 8 ? { prefix: undefined } : undefined
}

// 按原文顺序给出可以结束证据的位置。超长或折行的正文再按句末细分，
// 空格、逗号和字节数都不能证明一句话已经结束。表格和跨行记录始终整体交付。
function* recordEnds(
  lines: string[],
  starts: number[],
  map: ContextSourceMap,
  first: number,
  after: number,
  target: number,
  prefix?: string,
) {
  let wrapped = false
  for (let i = first; i < after; i++) {
    const record = regionAt(map, i)
    const last = record.kind === 'text' ? i : record.lastLine
    let offset = starts[i - 1]!
    const end = starts[last]!
    const line = lines[i - 1]!
    const nextRow =
      prefix &&
      i + 1 < after &&
      rowPrefix.exec(lines[i]!)?.[1] === prefix &&
      rowPrefix.exec(line)?.[1] === prefix &&
      !/(?:不|未|禁止|仅限|除非|[，,:：])\s*$/u.test(line)
    const continues =
      !nextRow && record.kind === 'text' && i + 1 < after && softWrap(line, lines[i]!, target)
    if (
      (wrapped || continues || end - offset > target) &&
      last === i &&
      record.kind !== 'cells' &&
      record.role !== 'table'
    ) {
      const contentEnd = line.trimEnd().length
      let previous = 0
      for (const mark of line.matchAll(/[。！？；]+|[.!?](?=\s)/gu)) {
        const next = mark.index + mark[0].length
        if (next >= contentEnd) {
          break
        }
        offset += Buffer.byteLength(line.slice(previous, next))
        yield offset
        previous = next
      }
    }
    if (!continues) {
      yield end
    }
    wrapped = continues
    i = last
  }
}

// 目标是软上限，短引文可和下一段一起保留。单句或记录自身超限时独立成块，
// 让交付层按完整原文计入预算，避免连累前后的可用证据。
function* evidenceEnds(ends: Iterable<number>, first: number, target: number, starts: number[]) {
  let last = first
  for (const end of ends) {
    if (
      last > first &&
      end - first > target &&
      (last - first >= target / 2 ||
        end - last > target ||
        lineAt(starts, last) !== lineAt(starts, end - 1))
    ) {
      yield last
      first = last
    }
    last = end
  }
  yield last
}

// 覆盖检索端标识符的全部字节，包括路径开头的 / 和参数前缀 --。
const identifierBytes = new Set(
  Buffer.from('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:/-'),
)

// 检索片段可在超长句内切开，但不能让片段首尾产生原文中不存在的独立编号。
function nextCut(raw: Buffer, first: number, end: number, target: number) {
  if (end - first <= target) {
    return end
  }
  let stop = first + target
  while ((raw[stop]! & 0xc0) === 0x80) {
    stop--
  }
  const min = first + Math.floor(target / 2)
  for (let i = stop - 1; i >= min; i--) {
    if (raw[i] === 10) {
      return i + 1
    }
  }
  const text = raw.toString('utf8', first, stop)
  const cut = Math.max(
    ...['。', '！', '？', '；', '. ', '? ', '! ', ' '].map((mark) => text.lastIndexOf(mark)),
  )
  if (cut > text.length / 2) {
    return first + Buffer.byteLength(text.slice(0, cut + 1))
  }
  if (identifierBytes.has(raw[stop]!)) {
    let start = stop
    while (start > first && identifierBytes.has(raw[start - 1]!)) {
      start--
    }
    if (start > first) {
      return start
    }
    // 单个连续串已超过目标时整体保留。交付预算不足时由组装层显式报告缺口。
    while (stop < end && identifierBytes.has(raw[stop]!)) {
      stop++
    }
  }
  return stop
}

// 只重新分配检索片段，父证据与必要条件不动。首选自然边界，出现空片或极短尾片
// 才按剩余字节均摊重试。长编号、空白串可以超过软目标，不能丢字或合成新的编号。
function childEnds(raw: Buffer, first: number, stop: number, size: number, adaptive: boolean) {
  const cut = (balance: boolean) => {
    const ends: number[] = []
    let tiny = 0
    for (let at = first; at < stop;) {
      const left = stop - at
      const target = balance ? Math.ceil(left / Math.ceil(left / size)) : size
      let end = nextCut(raw, at, stop, target)
      if (end < stop && stop - end <= size && !raw.toString('utf8', end, stop).trim()) {
        end = stop
      }
      if (end <= at || end > stop || (end < stop && (raw[end]! & 0xc0) === 0x80)) {
        throw new Error('检索片段的字节边界无效')
      }
      const content = adaptive ? raw.toString('utf8', at, end).trim() : undefined
      if (content === '') {
        if (ends.length) {
          ends[ends.length - 1] = end
        } else if (end === stop) {
          ends.push(end)
        }
      } else {
        if (content && Buffer.byteLength(content) < size / 8) {
          tiny++
        }
        ends.push(end)
      }
      at = end
    }
    return { ends, tiny }
  }
  const primary = cut(false)
  if (adaptive && primary.ends.length > 1 && primary.tiny) {
    const retry = cut(true)
    if (retry.tiny < primary.tiny) {
      return retry.ends
    }
  }
  return primary.ends
}

export function fileSections(
  title: string,
  body: string,
  map: ContextSourceMap,
  version: FileVersion = fileSplitterVersion,
): FilePart[] {
  const raw = Buffer.from(body)
  const lines = body.split('\n')
  if (body.endsWith('\n')) {
    lines.pop()
  }
  const starts = [0]
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i] === 10) {
      starts.push(i + 1)
    }
  }
  starts.push(raw.length)
  const { sections, reviewRequired } = structure(title, lines, map)
  if (reviewRequired && !map.reviewRequired) {
    throw new Error('旧版原件定位缺少复核标记，请重新提交原件')
  }
  const parts: FilePart[] = []
  const childSize = Math.max(1536, Math.ceil(raw.length / 4096))
  const parentSize = childSize * 3

  for (const [n, section] of sections.entries()) {
    const after = sections[n + 1]?.first ?? starts.length
    const required = merge(section.required)
    let first = starts[section.first - 1]!
    const end = starts[after - 1]!
    const adaptive = version === fileSplitterVersion
    const profile =
      adaptive &&
      (map.format === 'txt' || map.format === 'md') &&
      end - first > childSize * 1.5 &&
      required.length <= 32
        ? sectionProfile(lines, section.first, after)
        : undefined
    // 不改变折行与超长单句的判据，只在可靠的记录边界间缩短父证据。
    const partition = (target: number, prefix?: string) =>
      evidenceEnds(
        recordEnds(lines, starts, map, section.first, after, parentSize, prefix),
        first,
        target,
        starts,
      )
    // 离散条件过多时整节交付。密集段落若切出孤立片段或无法控制跨度，退回保守的结构切分。
    let ends: Iterable<number> = required.length > 32 ? [end] : partition(parentSize)
    if (profile) {
      const count = Math.ceil((end - first) / (childSize * 1.5))
      const target = Math.ceil((end - first) / count)
      const proposed = [...partition(target, profile.prefix)]
      if (proposed.length > 1 && end - proposed.at(-2)! < childSize / 8) {
        proposed.splice(-2, 1)
      }
      if (
        proposed.length > 1 &&
        proposed.every((stop, i) => {
          const length = stop - (proposed[i - 1] ?? first)
          return length >= childSize / 8 && length <= target * 1.5
        })
      ) {
        ends = proposed
      }
    }
    for (const stop of ends) {
      const exceptions: Span[] = []
      for (const { first: a, last: b } of required) {
        const start = starts[a - 1]!
        const finish = starts[b]!
        if (start < first) {
          exceptions.push(span(starts, start, Math.min(first, finish)))
        }
        if (finish > stop) {
          exceptions.push(span(starts, Math.max(stop, start), finish))
        }
      }
      const unit = { anchor: span(starts, first, stop), heading_path: section.path, exceptions }
      let at = first
      for (const until of childEnds(raw, first, stop, childSize, adaptive)) {
        if (parts.length >= 16_384) {
          // 新增边界不能让原本可以构建的文件超限。只用原结构重算一次，仍超限就拒绝。
          if (adaptive) {
            return fileSections(title, body, map, 'structure-v3')
          }
          throw new Error('结构片段数量超限')
        }
        parts.push({
          unit,
          chunk: {
            ordinal: parts.length,
            anchor: span(starts, at, until),
            content: raw.toString('utf8', at, until),
          },
        })
        at = until
      }
      first = stop
    }
  }
  return parts
}

function regionAt(map: ContextSourceMap, line: number) {
  let start = 0
  let end = map.regions.length - 1
  while (start < end) {
    const i = (start + end) >>> 1
    if (map.regions[i]!.lastLine < line) {
      start = i + 1
    } else {
      end = i
    }
  }
  return map.regions[start]!
}
