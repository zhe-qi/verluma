import type { ContextEvidence } from '@verluma/contract'

import type { EvidenceOption } from './assembly.ts'
import { comparableClaim } from './claims.ts'

// 只处理单锚点、双人逐行交替的纯文本。序号由原文唯一决定，调用者不能指定任意字节范围。
export function dialogueWindows(item: ContextEvidence): ContextEvidence[] | undefined {
  const location = item.locations[0]
  const source = location?.source
  const range = location?.range
  const region = source?.regions[0]
  if (
    item.source !== 'document' ||
    item.precision !== 'exact' ||
    item.reviewRequired ||
    item.locations.length !== 1 ||
    !location ||
    !range ||
    source?.format !== 'txt' ||
    source.regions.length !== 1 ||
    region?.kind !== 'text' ||
    (region.role !== undefined && region.role !== 'paragraph') ||
    region.firstLine !== range.first ||
    region.lastLine !== range.last ||
    item.text.length > 16384 ||
    range.toByte - range.fromByte !== Buffer.byteLength(item.text) ||
    /[\r\p{Script=Han}]|\b(?:prohibited|forbidden|except|unless|must|shall)\b/iu.test(item.text)
  ) {
    return undefined
  }
  const lines = item.text.split('\n')
  if (lines.length < 4 || lines.length > 32 || lines.length !== range.last - range.first + 1) {
    return undefined
  }
  // 数值和许可方向可能在其他轮次才出现，保留完整语境供冲突分组核对。
  if (item.text.split(/[。！？\n；]/u).some(comparableClaim)) {
    return undefined
  }
  const speakers = lines.map((line) => /^([A-Z][a-zA-Z'’ -]{0,35}):[ \t]+\S/u.exec(line)?.[1])
  if (
    speakers[0] === speakers[1] ||
    speakers.some((name, i) => !name || name !== speakers[i % 2])
  ) {
    return undefined
  }

  const key: unknown = JSON.parse(Buffer.from(item.ref, 'base64url').toString())
  const windows: ContextEvidence[] = []
  let fromByte = range.fromByte
  for (let start = 0; start < lines.length;) {
    const end = lines.length - start === 3 ? lines.length : start + 2
    const text = lines.slice(start, end).join('\n')
    const first = range.first + start
    const last = range.first + end - 1
    const toByte = fromByte + Buffer.byteLength(text)
    windows.push({
      ...item,
      text,
      ref: Buffer.from(JSON.stringify({ key, turn: windows.length })).toString('base64url'),
      locations: [
        {
          ...location,
          label: [...(location.headingPath ?? []), `第 ${first}–${last} 行`].join(' / '),
          range: { first, last, fromByte, toByte },
          source: { ...source, regions: [{ ...region, firstLine: first, lastLine: last }] },
        },
      ],
    })
    fromByte = toByte + 1
    start = end
  }
  return windows
}

const common = new Set(
  'what where when which who whose why how did does been was were has have had can could would should the any for his she her him their they them that this with and from about some are you'.split(
    ' ',
  ),
)

function terms(text: string) {
  return new Set(
    (text.toLowerCase().match(/[a-z]{3,}/g) ?? [])
      .filter((w) => !common.has(w))
      .map((w) => w.replace(/^(\w{3,})(?:ing|ed|s)$/, '$1')),
  )
}

// 保留原检索排名作为先验，按候选内的词频降低寒暄和重复称呼的影响。分数只参与预算排序。
export function focusDialogue(
  query: string,
  options: EvidenceOption[],
  matches: (item: ContextEvidence) => number[],
) {
  const wanted = terms(query)
  if (!wanted.size || options.length > 128 || options.some((o) => o.item.text.length > 16384)) {
    return options
  }
  const candidates = options.map((option, rank) => {
    const windows =
      option.background || option.literal.length || option.follows?.length
        ? undefined
        : dialogueWindows(option.item)
    return { option, rank, items: windows ?? [option.item] }
  })
  const count = candidates.reduce((n, c) => n + c.items.length, 0)
  if (count === options.length || count > 128) {
    return options
  }
  const frequency = new Map<string, number>()
  const rows = candidates.flatMap(({ option, rank, items }) => {
    return items.map((item) => {
      const words = [...terms(item.text.replace(/^[^:\n]{1,36}:/gm, ''))].filter((w) =>
        wanted.has(w),
      )
      for (const word of words) {
        frequency.set(word, (frequency.get(word) ?? 0) + 1)
      }
      return { option, item, rank, words }
    })
  })
  if (!frequency.size) {
    return options
  }
  return rows.map(({ option, item, rank, words }) => {
    const weight = words.reduce(
      (sum, w) => sum + Math.log((1 + rows.length) / (1 + frequency.get(w)!)),
      0,
    )
    return {
      ...option,
      item,
      // 局部摘录不得继承只出现在其他轮次中的命中，也不升级为逐字证明。
      matches: item === option.item ? option.matches : matches(item),
      dialogueScore: 3 / Math.sqrt(rank + 1) + Math.log1p(weight),
    }
  })
}
