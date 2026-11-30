import { dirname, join } from 'node:path'

import { up as findUp } from 'empathic/find'

export function findWorkspaceRoot(): string | undefined {
  const manifest = findUp('pnpm-workspace.yaml', { cwd: import.meta.dirname })
  return manifest && dirname(manifest)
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
