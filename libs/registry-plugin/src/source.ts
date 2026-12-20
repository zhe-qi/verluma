import { resolve } from 'node:path'

import * as ts from 'typescript/ast'
import { API } from 'typescript/async'

export type ReadSources = (
  paths: string[],
  violations: string[],
) => Promise<Map<string, ts.SourceFile>>

// 注册表只读取语法树，不需要构建项目快照。诊断与 AST 必须使用同一份源码。
export async function withSourceReader<A>(root: string, use: (read: ReadSources) => Promise<A>) {
  const api = new API({ cwd: resolve(root) })
  try {
    return await use(async (paths, violations) => {
      const files = new Map<string, ts.SourceFile>()
      await Promise.all(
        paths.map(async (path) => {
          const fileName = resolve(root, path)
          await using handle = await api.createSourceFileFromFile(fileName)
          const { sourceFile } = handle
          const { diagnostics } = await api.transpileModule(sourceFile.text, {
            fileName,
            reportDiagnostics: true,
          })
          if (diagnostics?.length) {
            violations.push(`${path}：TypeScript 语法错误（TS${diagnostics[0]!.code}）。`)
            return
          }
          files.set(path, sourceFile)
        }),
      )
      return files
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
