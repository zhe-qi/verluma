import { hash } from 'node:crypto'

// 标识符边界与原文核验共用。任何分词协议变化都要换版本；旧组会单独回读，直至补建。
export const identifierPattern = /(?:--|\/)?[a-zA-Z0-9]+(?:[_.:/-]+[a-zA-Z0-9]+)*/g
export const postingFormat = 'pair-code-v1'

const code = (token: string) => (token.length <= 256 ? '=' + token : '#' + hash('sha256', token))

// 词项只用于找候选。单字、相邻双字覆盖中文和混合短语，按码点遍历，不拆代理对。
// 大小写敏感的编号另存完整边界。不能按查询规划的长度上限截断原文。
export function postingTerms(title: string, content: string) {
  const source = title + '\n' + content
  const terms = new Set<string>()
  let before = ''
  for (const char of source.toLowerCase()) {
    terms.add(char)
    if (before) {
      terms.add(before + char)
    }
    before = char
  }
  for (const match of source.matchAll(identifierPattern)) {
    terms.add(code(match[0]))
  }
  return Array.from(terms)
}

function pairs(text: string) {
  const values = new Set<string>()
  let before = ''
  for (const char of text.toLowerCase()) {
    if (before) {
      values.add(before + char)
    }
    before = char
  }
  if (!values.size && before) {
    values.add(before)
  }
  return Array.from(values)
}

export function postingProbe(group: { terms: readonly string[]; codes: readonly string[] }) {
  const required = group.codes.map(code)
  const literal = pairs(group.terms[0] ?? '').slice(0, 64)
  const probes = new Set<string>(literal)
  for (const term of group.terms.slice(1)) {
    for (const token of pairs(term)) {
      probes.add(token)
      if (probes.size === 96) {
        break
      }
    }
    if (probes.size === 96) {
      break
    }
  }

  return { required, literal, probes: [...probes] }
}
