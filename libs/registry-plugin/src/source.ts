import { resolve } from 'node:path'

import * as ts from 'typescript/unstable/ast'
import { API } from 'typescript/unstable/async'

export type ReadSources = (
  paths: string[],
  violations: string[],
) => Promise<Map<string, ts.SourceFile>>

// 同一次扫描只启动一个 TS 进程。每个阶段独立释放快照，禁止跨项目复用已打开的文件。
export async function withSourceReader<A>(root: string, use: (read: ReadSources) => Promise<A>) {
  const api = new API({ cwd: resolve(root) })
  try {
    return await use(async (paths, violations) => {
      const files = new Map<string, ts.SourceFile>()
      const snapshot = await api.updateSnapshot({
        openFiles: paths.map((path) => resolve(root, path)),
      })
      try {
        await Promise.all(
          paths.map(async (path) => {
            const name = resolve(root, path)
            const program = (await snapshot.getDefaultProjectForFile(name))?.program
            const file = await program?.getSourceFile(name)
            if (!file || !program) {
              violations.push(`${path}：无法读取 TypeScript 源文件。`)
              return
            }
            const diagnostics = await program.getSyntacticDiagnostics(name)
            if (diagnostics.length) {
              violations.push(`${path}：TypeScript 语法错误（TS${diagnostics[0]!.code}）。`)
              return
            }
            files.set(path, file)
          }),
        )
        return files
      } finally {
        await snapshot.dispose()
      }
    })
  } finally {
    await api.close()
  }
}

export function exportedConstants(file: ts.SourceFile) {
  return file.statements
    .filter(ts.isVariableStatement)
    .filter(
      (s) =>
        s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        (s.declarationList.flags & ts.NodeFlags.Const) !== 0,
    )
    .flatMap((s) => s.declarationList.declarations)
}
