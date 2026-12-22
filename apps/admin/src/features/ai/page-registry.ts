// 同一路由有多个可操作实例时无法确定目标，拒绝交接。卸载只清除原实例。
export function createPageRegistry<T>() {
  const pages = new Map<string, Set<T>>()
  return {
    register(pathname: string, page: T) {
      const entries = pages.get(pathname) ?? new Set<T>()
      pages.set(pathname, entries)
      entries.add(page)
      return () => {
        entries.delete(page)
        if (!entries.size && pages.get(pathname) === entries) {
          pages.delete(pathname)
        }
      }
    },
    current(pathname: string) {
      const entries = pages.get(pathname)
      return entries?.size === 1 ? entries.values().next().value : undefined
    },
  }
}
