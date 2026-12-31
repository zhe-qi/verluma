// 只放行无歧义的单行正文。缩进、列表、自动链接、实体和其他标记交给原解析器。
export function isPlainMarkdownLine(value: string): boolean {
  return (
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ，。！？、；：“”‘’（）《》…,.!?;]*$/u.test(value) &&
    !/^\d+\./.test(value) &&
    !/www\./i.test(value) &&
    !value.endsWith(' ') &&
    !value.includes('  ')
  )
}
