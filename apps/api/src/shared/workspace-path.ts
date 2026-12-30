import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function findWorkspaceRoot(): string | undefined {
  let dir = import.meta.dirname
  // oxlint-disable-next-line verluma/no-sync-io -- 保持启动脚本和运行时共用的同步路径接口，仅检查清单是否存在。
  while (!existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    const parent = dirname(dir)
    if (parent === dir) {
      return undefined
    }
    dir = parent
  }
  return dir
}

export function resolveWorkspacePath(relativePath: string): string {
  const root = findWorkspaceRoot()
  if (!root) {
    throw new Error(
      `无法定位工作区文件 ${relativePath}，从 ${import.meta.dirname} 向上未找到 pnpm-workspace.yaml`,
    )
  }
  return join(root, relativePath)
}
