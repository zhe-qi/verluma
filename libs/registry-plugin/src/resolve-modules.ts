interface ModuleEntry {
  readonly id: string
  readonly deps?: readonly string[]
}

/** 普通切片以目录声明已安装。带清单的切片须先满足全部传递依赖，按依赖顺序输出。 */
export function resolveActiveModules<T extends ModuleEntry>(
  manifests: readonly T[],
  installedModuleIds: ReadonlySet<string>,
): T[] {
  const byId = new Map<string, T>()
  for (const manifest of manifests) {
    if (byId.has(manifest.id)) {
      throw new Error(`模块重复：${manifest.id}`)
    }
    byId.set(manifest.id, manifest)
  }
  const active: T[] = []
  const resolved = new Map<string, boolean>()
  const visiting = new Set<string>()
  function visit(id: string): boolean {
    const cached = resolved.get(id)
    if (cached !== undefined) {
      return cached
    }
    if (!installedModuleIds.has(id)) {
      return false
    }
    const manifest = byId.get(id)
    if (!manifest) {
      return true
    }
    if (visiting.has(id)) {
      throw new Error(`模块循环依赖：${[...visiting, id].join(' → ')}`)
    }
    visiting.add(id)
    const complete = (manifest.deps ?? []).map(visit).every(Boolean)
    visiting.delete(id)
    resolved.set(id, complete)
    if (complete) {
      active.push(manifest)
    }
    return complete
  }
  for (const { id } of manifests) {
    visit(id)
  }
  return active
}
