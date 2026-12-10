import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'

import { runScript, trySync } from '../effect-script.ts'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const targetName = args.find((a) => !a.startsWith('-'))

if (!targetName || !/^[a-z][a-z0-9-]{1,30}$/.test(targetName)) {
  console.error('用法：pnpm rename <project-name> [--dry-run]')
  console.error('示例：pnpm rename acme-cloud --dry-run')
  console.error('要求：小写字母开头，仅含 a-z / 0-9 / -，长度 2~31 位。')
  process.exit(1)
}

const snakeName = targetName.replaceAll('-', '_')
const upperSnakeName = snakeName.toUpperCase()
const pascalName = targetName
  .split('-')
  .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
  .join('')

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agents',
  '.tanstack',
  'dist',
  '.logs',
  'coverage',
  'test-results',
  'playwright-report',
])
const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.sql',
  '.html',
  '.css',
  '.cedar',
  '.example',
  '.txt',
])

// 固定的工具名、磁盘路径和上游定位参数随模板交付，业务包名和规则命名空间随项目改名。
const fixedToolNames = [
  /https:\/\/github\.com\/zhe-qi\/verluma(?:\.git)?(?=[/\s)"'<>]|$)/,
  /oxlint-verluma-plugin(?:\.test)?\.mjs/,
  /verluma\.(?:lock|ts)\b/,
  /pnpm verluma\b/,
  /"verluma"(?=\s*:\s*"node scripts\/dev\/verluma\.ts")/,
  /VERLUMA_UPSTREAM(?:=\.\.\/verluma)?/,
]
const replacements = new Map([
  ['@verluma/', `@${targetName}/`],
  ['verluma_app', `${snakeName}_app`],
  ['verluma_mock', `${snakeName}_mock`],
  ['VERLUMA', upperSnakeName],
  ['Verluma', pascalName],
])
const renameTokens = new RegExp(
  [...fixedToolNames.map((name) => name.source), ...replacements.keys(), 'verluma'].join('|'),
  'g',
)

function collectFiles(dir: string, acc: string[] = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry
    if (SKIP_DIRS.has(name)) {
      continue
    }
    const full = join(dir, name)
    if (entry.isDirectory()) {
      collectFiles(full, acc)
    } else if (
      entry.isFile() &&
      (name === 'Dockerfile' || name === '.env.example' || TEXT_EXTS.has(extname(name)))
    ) {
      if (name !== 'pnpm-lock.yaml' && name !== 'rename.ts') {
        acc.push(full)
      }
    }
  }
  return acc
}

await runScript(
  Effect.gen(function* () {
    const files = yield* trySync(() => collectFiles(resolve(process.cwd())))
    let changedCount = 0

    for (const file of files) {
      const original = yield* trySync(() => readFileSync(file, 'utf8'))
      const projectName = extname(file) === '.sql' ? snakeName : targetName
      const updated = original.replace(renameTokens, (token) =>
        token === 'verluma' ? projectName : (replacements.get(token) ?? token),
      )

      if (updated !== original) {
        changedCount += 1
        if (dryRun) {
          console.log(`[dry-run] ${file}`)
        } else {
          yield* trySync(() => writeFileSync(file, updated, 'utf8'))
        }
      }
    }

    console.log(
      dryRun
        ? `✓ [dry-run] 共扫描 ${files.length} 个文件，将更新 ${changedCount} 个文件。`
        : `✓ 已将项目重命名为 ${targetName}（共更新 ${changedCount} 个文件），请随后执行 pnpm install 刷新 lockfile。`,
    )
  }),
)
