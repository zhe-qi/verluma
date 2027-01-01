// 相同主体、条件与计量单位才可比较。保留相反陈述，不能依出现顺序选择其中之一。
export function comparableClaim(fragment: string) {
  const text = fragment.normalize('NFKC').replaceAll(/\s+/gu, '')
  if (!text || text.length > 512 || ambiguousDirection(text)) {
    return undefined
  }
  const rule = text
    .replaceAll(/不可以|不允许|不得|不可|禁止|不准/gu, '禁止')
    .replaceAll(/可以|允许|准许/gu, '允许')
  const numeric =
    /[+-]?\d+(?:\.\d+)?(?=个?工作日|天|日|次|小时|分钟|秒|条|年|%|元|件|个月|周|公里|千米|公斤|吨|千克|升)|[一二三四五六七八九十百]+(?=天|日|小时|分钟|年)/gu
  const key = rule
    .replaceAll(/禁止|允许/gu, '#')
    .replaceAll(numeric, '#')
    .replaceAll(
      /((?:状态|位置|地点|地址|版本|编号)(?:标为|标注为|显示为|是|为|:))([^,。;]{1,64})(?=,|$)/gu,
      '$1#',
    )
  return key !== rule && key.replaceAll('#', '').length >= 2 ? { key, rule } : undefined
}

export function ambiguousDirection(fragment: string) {
  return /不得不|不能不|不可不|并非不|不禁止|并非禁止|不是不|禁止不|未禁止|不排除/u.test(fragment)
}

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const common = new Set(
  '请 参照 参见 依据 按照 详见 遵守 规定 制度 手册 要求 办理 条件 细则 流程 文件 适用 以下 其中 具体 需要 根据 内容 相关'.split(
    ' ',
  ),
)

export function referenceTerms(text: string, title: string) {
  const fragment =
    text.split(/[。；！？\n]/u).find((row) => row.includes('《' + title + '》')) ?? ''
  const description = fragment.replaceAll(/《[^》]+》/gu, '')
  return [...words.segment(description)]
    .filter((part) => part.isWordLike && part.segment.length >= 2 && !common.has(part.segment))
    .map((part) => part.segment)
}
