import { readdirSync, type Dirent } from 'node:fs'
import { join, matchesGlob } from 'node:path'

/** 交付文件集合只在这些源码根下取值，避免把构建产物与依赖目录纳入断言。 */
export const deliveryRoots = [
  '.agents/skills',
  'apps/api/src',
  'apps/admin/src',
  'apps/admin/e2e',
  'libs/contract/src',
  'libs/db/src',
  'libs/csv',
  'libs/excelize',
  'libs/typst',
  'docs',
  'scripts',
] as const

const skippedDirectories = new Set([
  'node_modules',
  'dist',
  'bin',
  'offline',
  'target',
  'experiment',
  'coverage',
  '.logs',
  'test-results',
  'playwright-report',
])

export function isDeliveryDirectory(entry: Dirent): boolean {
  return entry.isDirectory() && !skippedDirectories.has(entry.name)
}

type DeliveryFileLookup = (prefix: string, matches: (file: string) => boolean) => boolean

export function deliveryGlobError(glob: string, hasFile: DeliveryFileLookup): string | undefined {
  const wildcard = glob.search(/[*?[{]/)
  const prefix = wildcard < 0 ? glob : glob.slice(0, wildcard)
  if (!hasFile(prefix, (file) => file.startsWith(prefix) && matchesGlob(file, glob))) {
    return `文件 glob 未匹配任何文件：${glob}`
  }
  return undefined
}

/** 同一清单的 glob 共享目录读取结果。下次 lint 重新读取，以感知文件改名和删除。 */
export function createDeliveryFileLookup(rootDir: string): DeliveryFileLookup {
  const directories = new Map<string, readonly Dirent[]>()

  function readEntries(path: string): readonly Dirent[] {
    const cached = directories.get(path)
    if (cached) {
      return cached
    }
    let entries: Dirent[]
    try {
      // oxlint-disable-next-line verluma/no-sync-io -- Oxlint 规则同步运行，只读取 glob 前缀涉及的目录。
      entries = readdirSync(join(rootDir, path), { withFileTypes: true })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
      entries = []
    }
    directories.set(path, entries)
    return entries
  }

  return (prefix, matches) => {
    function visit(path: string): boolean {
      const directory = `${path}/`
      if (!prefix.startsWith(directory) && !directory.startsWith(prefix)) {
        return false
      }
      return readEntries(path).some((entry) => {
        const child = directory + entry.name
        return entry.isFile() ? matches(child) : isDeliveryDirectory(entry) && visit(child)
      })
    }
    return deliveryRoots.some(visit)
  }
}
