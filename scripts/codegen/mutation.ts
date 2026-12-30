#!/usr/bin/env node
/**
 * 增量变异测试入口：只把 git 变更里的纯函数文件交给 Stryker。
 *
 * 用法：
 *   pnpm mutation                # 仅变异相对 HEAD 变更的 logic.ts / contract core
 *   pnpm mutation --since origin/main
 *   pnpm mutation --files apps/api/src/features/users/logic.ts
 *   pnpm mutation:all            # 忽略变更集，按 stryker.config.mjs 全量跑
 *   pnpm mutation --dry-run   # 只打印本次将变异的文件
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'

import { runScript, trySync } from '../effect-script.ts'

const argv = process.argv.slice(2)
const runAll = argv.includes('--all')
const dryRun = argv.includes('--dry-run')

function readOption(name: string) {
  const equals = argv.find((item) => item.startsWith(`${name}=`))
  if (equals) {
    return equals.slice(name.length + 1)
  }
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const since = readOption('--since') ?? 'HEAD'
const explicitFiles = readOption('--files')
  ?.split(',')
  .map((file) => file.trim())
  .filter(Boolean)

const MUTABLE_PATTERNS = [
  /^apps\/api\/src\/features\/.+\/(?:ai\.)?logic\.ts$/,
  /^apps\/api\/src\/shared\/data-scope\/plan\.ts$/,
  /^libs\/contract\/src\/core\/.+\.ts$/,
]

function isMutableFile(file: string) {
  return (
    MUTABLE_PATTERNS.some((pattern) => pattern.test(file)) &&
    !file.endsWith('.test.ts') &&
    !file.endsWith('.d.ts')
  )
}

const runGit = Effect.fnUntraced(function* (gitArgs: string[]) {
  const result = yield* Effect.sync(() => spawnSync('git', gitArgs, { encoding: 'utf8' }))
  if (result.error) {
    console.error(`✗ 无法执行 git：${result.error.message}`)
    return yield* Effect.fail(1)
  }
  if (result.status !== 0) {
    console.error(`✗ git ${gitArgs.join(' ')} 执行失败：${result.stderr.trim()}`)
    return yield* Effect.fail(result.status ?? 1)
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
})

const collectChangedFiles = Effect.fnUntraced(function* () {
  const branchFiles =
    since === 'HEAD'
      ? []
      : yield* runGit(['diff', '--name-only', '--diff-filter=d', `${since}...HEAD`])
  const workingFiles = yield* runGit(['diff', '--name-only', '--diff-filter=d', 'HEAD'])
  const untrackedFiles = yield* runGit(['ls-files', '--others', '--exclude-standard'])
  const files = new Set([...branchFiles, ...workingFiles, ...untrackedFiles])
  return [...files].filter(isMutableFile).sort()
})

await runScript(
  Effect.gen(function* () {
    let mutate
    if (runAll) {
      console.log('▸ 变异范围：stryker.config.mjs 全量目标（增量缓存仍会复用）')
    } else if (explicitFiles && explicitFiles.length > 0) {
      mutate = explicitFiles
      console.log(`▸ 变异范围（--files 指定 ${mutate.length} 个文件）：`)
      for (const file of mutate) {
        console.log(`  - ${file}`)
      }
    } else {
      mutate = yield* collectChangedFiles()
      if (mutate.length === 0) {
        console.log('✓ 相对 HEAD 没有变更的 logic.ts / contract core 文件，跳过变异测试。')
        return 0
      }
      console.log(`▸ 变异范围（${mutate.length} 个变更文件）：`)
      for (const file of mutate) {
        console.log(`  - ${file}`)
      }
    }

    if (dryRun) {
      console.log('✓ dry-run：未启动 Stryker。')
      return 0
    }

    const require = createRequire(import.meta.url)
    const strykerRoot = yield* trySync(() =>
      dirname(require.resolve('@stryker-mutator/core/package.json')),
    )
    const strykerBin = join(strykerRoot, 'bin', 'stryker.js')
    const strykerArgs = ['run', '--incremental']

    if (mutate) {
      strykerArgs.push('--mutate', mutate.join(','))
    }

    const result = yield* Effect.sync(() =>
      spawnSync(process.execPath, [strykerBin, ...strykerArgs], {
        cwd: process.cwd(),
        stdio: 'inherit',
      }),
    )

    if (result.error) {
      console.error(`✗ 无法启动 Stryker：${result.error.message}`)
      return 1
    }

    return result.status ?? 1
  }),
  (error) => (typeof error === 'number' ? error : undefined),
)
