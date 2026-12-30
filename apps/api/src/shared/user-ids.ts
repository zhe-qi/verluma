export function uniqueUserIds(ids: readonly string[]) {
  return [...new Set(ids.map((id) => id.toLowerCase()))]
}
