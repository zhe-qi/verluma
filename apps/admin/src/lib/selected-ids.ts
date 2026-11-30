/** 只调整本次操作涉及的项，保留其他页的选择及原有顺序。 */
export function updateSelectedIds<T extends string>(
  previous: readonly T[],
  affectedIds: readonly T[],
  checked: boolean,
): T[] {
  if (checked) {
    return [...new Set([...previous, ...affectedIds])]
  }
  const removed = new Set(affectedIds)
  return previous.filter((id) => !removed.has(id))
}
