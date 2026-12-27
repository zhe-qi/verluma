#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

import {
  RegistryValidationError,
  bindingRoots,
  registryOutputPaths,
  registrySourcePaths,
  syncRegistries,
  templateOutputPaths,
  templateSourcePaths,
} from './generate.ts'

const execFileAsync = promisify(execFile)

async function findUnstagedRegistryPaths(rootDir: string): Promise<readonly string[]> {
  try {
    const trackedPaths = [
      ...Object.values(registrySourcePaths),
      ...Object.values(templateSourcePaths),
      ...registryOutputPaths,
      ...Object.values(bindingRoots).flatMap((root) =>
        ['absent', 'installed', 'gen'].map((kind) => `:(glob)${root}/*.${kind}.ts`),
      ),
      ...Object.values(templateOutputPaths),
    ]
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain', '--untracked-files=all', '--', ...trackedPaths],
      { cwd: rootDir, encoding: 'utf8' },
    )
    const unstaged: string[] = []
    for (const line of stdout.split('\n')) {
      if (line.length < 4) {
        continue
      }
      const workTreeStatus = line[1]
      const filePath = line.slice(3).trim()
      if (workTreeStatus !== ' ') {
        unstaged.push(filePath)
      }
    }
    return unstaged
  } catch {
    // 非 Git 工作目录时降级为纯工作树检查。
    return []
  }
}

/** 运行注册表生成/校验 CLI；返回进程退出码，便于单测调用且导入本模块不会产生副作用。 */
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        check: { type: 'boolean' },
        staged: { type: 'boolean' },
        root: { type: 'string' },
      },
    })
    const rootDir = values.root ?? process.cwd()
    const check = Boolean(values.check || values.staged)
    const result = await syncRegistries({ rootDir, check })
    if (!result.ok) {
      process.stderr.write(
        `注册表需要重新生成，请运行 pnpm gen：\n${result.driftedFiles.map((path) => `  - ${path}`).join('\n')}\n`,
      )
      return 1
    }
    if (values.staged) {
      const unstaged = await findUnstagedRegistryPaths(rootDir)
      if (unstaged.length > 0) {
        process.stderr.write(
          `以下注册表源文件或生成产物存在未暂存变更，提交前请同步暂存（git add）：\n${unstaged.map((path) => `  - ${path}`).join('\n')}\n`,
        )
        return 1
      }
    }
    if ('changedFiles' in result && result.changedFiles.length > 0) {
      process.stdout.write(
        `已更新注册表：\n${result.changedFiles.map((path) => `  - ${path}`).join('\n')}\n`,
      )
    } else {
      process.stdout.write('注册表已是最新。\n')
    }
    return 0
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(
      error instanceof RegistryValidationError ? `${detail}\n` : `注册表同步失败：${detail}\n`,
    )
    return 1
  }
}

async function isDirectExecution(): Promise<boolean> {
  if (!process.argv[1]) {
    return false
  }
  try {
    const [entry, self] = await Promise.all([
      realpath(process.argv[1]),
      realpath(fileURLToPath(import.meta.url)),
    ])
    return entry === self
  } catch {
    return false
  }
}

if (await isDirectExecution()) {
  process.exitCode = await runCli()
}
