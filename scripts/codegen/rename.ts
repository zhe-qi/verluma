import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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

const PLUGIN_PLACEHOLDER = '__VERLUMA_OXLINT_PLUGIN_FILE__'

function collectFiles(dir: string, acc: string[] = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) {
      continue
    }
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectFiles(full, acc)
    } else if (
      entry === 'Dockerfile' ||
      entry === '.env.example' ||
      TEXT_EXTS.has(extname(entry))
    ) {
      if (
        entry !== 'pnpm-lock.yaml' &&
        entry !== 'rename.ts' &&
        entry !== 'oxlint-verluma-plugin.mjs'
      ) {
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
      const isSqlFile = extname(file) === '.sql'
      let updated = original
        // 保护自定义 oxlint 插件固定文件名不被破坏
        .replaceAll('oxlint-verluma-plugin.mjs', PLUGIN_PLACEHOLDER)
        .replaceAll('@verluma/', `@${targetName}/`)
        .replaceAll('verluma_app', `${snakeName}_app`)
        .replaceAll('verluma_mock', `${snakeName}_mock`)
        .replaceAll('VERLUMA', upperSnakeName)
        .replaceAll('Verluma', pascalName)

      // SQL 文件中的数据库/角色标识符严禁含连字符，统一使用 snakeName
      updated = isSqlFile
        ? updated.replaceAll('verluma', snakeName)
        : updated.replaceAll('verluma', targetName)

      updated = updated.replaceAll(PLUGIN_PLACEHOLDER, 'oxlint-verluma-plugin.mjs')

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
