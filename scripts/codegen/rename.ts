import { execFileSync } from 'node:child_process'
import {
  globSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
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
const camelName = pascalName.charAt(0).toLowerCase() + pascalName.slice(1)

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agents',
  '.tanstack',
  '.cache',
  'dist',
  'target',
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
  /verluma-banner\.jpg/,
  /\bverluma-(?:excelize|csv)\b/,
  /\bverluma_csv\.wasm\b/,
  /verluma\.(?:accept\.lock|lock|ts)\b/,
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
    const root = resolve(process.cwd())
    const files = yield* trySync(() => {
      // 只纳入仓库技能入口，保留其他本地代理配置和链接目标。
      const guides = globSync('.agents/skills/*/SKILL.md', { cwd: root })
        .map((file) => join(root, file))
        .filter((file) => lstatSync(file).isFile() && realpathSync(file) === file)
      return collectFiles(root, guides)
    })
    const changed: string[] = []

    for (const file of files) {
      const original = yield* trySync(() => readFileSync(file, 'utf8'))
      const projectName = extname(file) === '.sql' ? snakeName : targetName
      const updated = original.replace(renameTokens, (token, offset: number) => {
        if (token !== 'verluma') {
          return replacements.get(token) ?? token
        }
        // 包名允许连字符，TypeScript 标识符和同名的 Redis 命令须保留驼峰写法。
        return /[A-Z]/.test(original.charAt(offset + token.length)) ? camelName : projectName
      })

      if (updated !== original) {
        changed.push(relative(root, file))
        if (dryRun) {
          console.log(`[dry-run] ${file}`)
        } else {
          yield* trySync(() => writeFileSync(file, updated, 'utf8'))
        }
      }
    }

    if (!dryRun && changed.length && root === resolve(import.meta.dirname, '../..')) {
      // 只整理本次更名影响的文件，避免改动其他业务代码。
      const sources = changed.filter((file) => /\.(?:[jt]sx?|mjs|json|css)$/.test(file))
      if (sources.length) {
        yield* trySync(() =>
          execFileSync(
            'pnpm',
            ['exec', 'vp', 'fmt', '-c', '.oxfmtrc.json', '--write', '--', ...sources],
            {
              stdio: 'inherit',
            },
          ),
        )
      }
      // 包名长度变化会影响生成代码的折行。重装依赖前，新名称的 bin 还未链接。
      yield* trySync(() =>
        execFileSync(process.execPath, ['libs/registry-plugin/src/cli.ts'], { stdio: 'inherit' }),
      )
    }
    console.log(
      dryRun
        ? `✓ [dry-run] 共扫描 ${files.length} 个文件，将更新 ${changed.length} 个文件。`
        : `✓ 已将项目重命名为 ${targetName}（共更新 ${changed.length} 个文件），请随后执行 pnpm install 刷新 lockfile。`,
    )
  }),
)
