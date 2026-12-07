import { resolve } from 'node:path'

import * as ts from 'typescript/unstable/ast'
import { API } from 'typescript/unstable/async'

/** TypeScript 7 通过同一原生编译器快照提供源码树及其语法诊断。 */
export async function readSourceFiles(root: string, paths: string[], violations: string[]) {
  const files = new Map<string, ts.SourceFile>()
  const api = new API({ cwd: resolve(root) })
  try {
    const snapshot = await api.updateSnapshot({
      openFiles: paths.map((path) => resolve(root, path)),
    })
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
    await snapshot.dispose()
  } finally {
    await api.close()
  }
  return files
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
