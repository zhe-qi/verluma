/** 文本标识按位置编码。保留既有 JSON 数组格式，避免升级时改变锁键与幂等键。 */
export function tupleKey(...parts: readonly [string, string, ...string[]]): string {
  return JSON.stringify(parts)
}
