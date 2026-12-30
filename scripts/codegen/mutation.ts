#!/usr/bin/env node
/**
 * 增量变异测试入口：根据源码或关联测试的变更选择纯函数。
 *
 * 用法：
 *   pnpm mutation                # 按相对 HEAD 的变更选择目标
 *   pnpm mutation --since origin/main
 *   pnpm mutation --files apps/api/src/features/users/logic.ts
 *   pnpm mutation:all            # 忽略变更集，按 stryker.config.mjs 全量跑
 *   pnpm mutation --dry-run   # 只打印变异目标与关联测试
 *   pnpm mutation --check     # 仅运行初始测试
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Effect } from 'effect'

import { errorMessage, runScript, trySync } from '../effect-script.ts'
import { mutationCacheFile, mutationTests, mutationTargets } from './mutation-scope.ts'

const { values } = parseArgs({
  options: {
    all: { type: 'boolean' },
    files: { type: 'string' },
    since: { type: 'string', default: 'HEAD' },
    'dry-run': { type: 'boolean' },
    check: { type: 'boolean' },
    force: { type: 'boolean' },
  },
})
const since = values.since
const explicitFiles = values.files
  ?.split(',')
  .map((file) => file.trim().replaceAll('\\', '/').replace(/^\.\//, ''))
  .filter(Boolean)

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
  return new Set([...branchFiles, ...workingFiles, ...untrackedFiles])
})

await runScript(
  Effect.gen(function* () {
    if (explicitFiles && (!explicitFiles.length || values.all)) {
      console.error('--files 需要指定源码路径，且不能与 --all 同时使用')
      return 1
    }
    const targets = yield* trySync(() => mutationTargets())
    let mutate: string[]
    if (values.all) {
      mutate = [...targets.keys()]
    } else if (explicitFiles) {
      mutate = [...new Set(explicitFiles)]
    } else {
      const changed = yield* collectChangedFiles()
      mutate = [...targets]
        .filter(([file, tests]) => changed.has(file) || tests.some((test) => changed.has(test)))
        .map(([file]) => file)
    }
    if (!mutate.length) {
      console.log('没有匹配的变异目标，跳过变异测试。')
      return 0
    }
    const tests = yield* trySync(() => mutationTests(targets, mutate))
    for (const [title, files] of [
      ['变异目标', mutate],
      ['关联测试', tests],
    ] as const) {
      console.log(`▸ ${title}（${files.length} 个文件）`)
      for (const file of files) {
        console.log(`  - ${file}`)
      }
    }

    if (values['dry-run']) {
      console.log('✓ dry-run：未启动 Stryker。')
      return 0
    }

    const require = createRequire(import.meta.url)
    const strykerRoot = yield* trySync(() =>
      dirname(require.resolve('@stryker-mutator/core/package.json')),
    )
    const strykerBin = join(strykerRoot, 'bin', 'stryker.js')
    const cache = yield* trySync(() => mutationCacheFile(mutate, tests))
    const strykerArgs = ['run', '--incremental', '--incrementalFile', cache]

    strykerArgs.push('--mutate', mutate.join(','), '--testFiles', tests.join(','))
    if (values.check) {
      strykerArgs.push('--dryRunOnly')
    }
    if (values.force) {
      strykerArgs.push('--force')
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
  (error) => {
    if (typeof error === 'number') {
      return error
    }
    console.error(errorMessage(error))
    return 1
  },
)
