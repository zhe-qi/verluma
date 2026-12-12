#!/usr/bin/env node
// ast-grep 结构化改写安全入口。
//
// 默认只预览匹配与 diff；传 `--apply` 才会执行 `--update-all` 写盘。
// 用法示例：
//   pnpm codemod --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --path libs/contract/src
//   pnpm codemod --pattern 'z.string().uuid()' --rewrite 'z.uuid()' --glob 'libs/**/*.ts' --apply
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Effect } from 'effect'

import { runScript } from '../effect-script.ts'

await runScript(
  Effect.gen(function* () {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
      allowPositionals: true,
      options: {
        pattern: { type: 'string', short: 'p' },
        rewrite: { type: 'string', short: 'r' },
        lang: { type: 'string', short: 'l', default: 'ts' },
        glob: { type: 'string', multiple: true },
        path: { type: 'string', multiple: true },
        apply: { type: 'boolean', default: false },
        interactive: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        strictness: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })

    if (values.help || !values.pattern) {
      console.log(`Verluma ast-grep 结构化改写

用法：pnpm codemod --pattern '<AST 模式>' [--rewrite '<替换>'] [选项]

  --pattern, -p <text>     ast-grep 模式（支持 $A / $$$ARGS 等元变量）
  --rewrite, -r <text>     AST 替换模板；--apply 时必填
  --lang, -l <lang>        语言（默认 ts；可选 tsx/js/jsx/json/yaml 等）
  --glob <glob>            文件 glob，可重复（如 'libs/**/*.ts'）
  --path <path>            搜索路径，可重复（默认 .）
  --apply                  直接写盘（等价 ast-grep --update-all）
  --interactive            交互式逐项确认（与 --apply 二选一）
  --strictness <mode>      cst / smart / ast / relaxed / signature / template
  --json                   输出 JSON（预览时便于 Agent 解析）
  --help, -h               显示帮助

示例：
  pnpm codemod --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --path libs/contract/src
  pnpm codemod --pattern 'z.string().uuid()' --rewrite 'z.uuid()' --glob 'libs/**/*.ts'
  pnpm codemod --pattern 'z.string().email()' --rewrite 'z.email()' --glob 'libs/**/*.ts' --apply

安全约定：
  1. 先不带 --apply 预览；必要时加 --json 让 Agent 读匹配。
  2. 确认 diff 后再 --apply；写盘后运行 pnpm check。
  3. 符号级重命名使用 MCP 的 rename，先显式传 dry_run: true 预览。`)
      return values.help ? 0 : 1
    }

    if (values.apply && !values.rewrite) {
      console.error('✗ --apply 必须同时提供 --rewrite。')
      return 1
    }
    if (values.apply && values.interactive) {
      console.error('✗ --apply 与 --interactive 不能同时使用。')
      return 1
    }
    if (values.apply && values.json) {
      console.error('✗ --apply 与 --json 不能同时使用；请先 --json 预览。')
      return 1
    }

    const require = createRequire(import.meta.url)
    const cliRoot = dirname(require.resolve('@ast-grep/cli/package.json'))
    const binary = join(cliRoot, process.platform === 'win32' ? 'ast-grep.exe' : 'ast-grep')

    const args = ['run', '--pattern', values.pattern, '--lang', values.lang]
    if (values.rewrite) {
      args.push('--rewrite', values.rewrite)
    }
    if (values.strictness) {
      args.push('--strictness', values.strictness)
    }
    if (values.json) {
      args.push('--json=pretty')
    }
    if (values.interactive) {
      args.push('--interactive')
    }
    if (values.apply) {
      args.push('--update-all')
      console.error('! 即将写盘。建议先预览，并在写盘后运行 pnpm check。')
    }
    for (const glob of values.glob ?? []) {
      args.push('--globs', glob)
    }

    const paths = [...(values.path ?? []), ...positionals]
    args.push(...(paths.length > 0 ? paths : ['.']))

    const result = yield* Effect.sync(() =>
      spawnSync(binary, args, { cwd: process.cwd(), stdio: 'inherit' }),
    )
    if (result.error) {
      console.error(`✗ 无法启动 ast-grep：${result.error.message}`)
      return 1
    }

    if (values.apply && result.status === 0) {
      console.error('✓ 改写完成；用 git diff 查看变更。')
      console.error('下一步：pnpm typecheck && pnpm test && pnpm lint')
    }

    return result.status ?? 1
  }),
)
