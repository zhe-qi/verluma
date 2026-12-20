import { spawnSync } from 'node:child_process'
import { dirname, relative, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Option, Schema } from 'effect'

import { errorMessage, runScript, trySync } from '../effect-script.ts'

const version = '0.79.0'
const rules = ['missingEffectContext', 'floatingEffectInVitest', 'missingStarInYieldEffectGen']
const plugin = {
  name: '@effect/language-service',
  diagnostics: true,
  noExternal: true,
  diagnosticSeverity: Object.fromEntries(rules.map((rule) => [rule, 'error'])),
}
const readReport = Schema.decodeUnknownOption(
  Schema.Struct({
    summary: Schema.Struct({
      filesChecked: Schema.Int,
      totalFiles: Schema.Int,
      filesWithoutPlugin: Schema.Int,
      errors: Schema.Int,
      warnings: Schema.Int,
      messages: Schema.Int,
    }),
    files: Schema.optional(
      Schema.Array(
        Schema.Struct({
          file: Schema.NonEmptyString,
          detectedEffect: Schema.String,
          supportedEffect: Schema.String,
        }),
      ),
    ),
    diagnostics: Schema.Array(
      Schema.Struct({
        file: Schema.NonEmptyString,
        line: Schema.Int,
        column: Schema.Int,
        name: Schema.NonEmptyString,
        severity: Schema.Literals(['error', 'warning', 'message']),
        message: Schema.NonEmptyString,
      }),
    ),
  }),
)

export function effectReport(raw: unknown, code: number, expected: string[], dir: string) {
  const parsed = readReport(raw)
  if (Option.isNone(parsed)) {
    throw new Error('Effect 诊断输出格式不正确')
  }
  const { summary, files = [], diagnostics } = parsed.value
  const { filesChecked, totalFiles, filesWithoutPlugin, errors, warnings, messages } = summary
  const path = (file: string) => relative(dir, resolve(dir, file)).replaceAll('\\', '/')
  const supported = new Set(
    files
      .filter((f) => f.detectedEffect === 'v4' && f.supportedEffect === 'v4')
      .map((f) => path(f.file)),
  )
  // 单独对照 tsc 清单，防止计数相符却漏扫文件、重复计数或未识别出 Effect 4。
  const missing = expected.map(path).filter((file) => !supported.has(file))
  const coverage = {
    expected: expected.length,
    totalFiles,
    filesChecked,
    filesWithoutPlugin,
    supported: supported.size,
    missing,
  }
  const complete =
    filesChecked > 0 &&
    filesChecked === totalFiles &&
    filesWithoutPlugin === 0 &&
    filesChecked === files.length &&
    filesChecked === supported.size &&
    filesChecked === expected.length &&
    missing.length === 0
  // 非目标规则的 error 也会让原 CLI 退出 1，先校验工具结果再过滤。
  const counts = Object.groupBy(diagnostics, (d) => d.severity)
  if (
    code !== Number(errors > 0) ||
    errors !== (counts.error?.length ?? 0) ||
    warnings !== (counts.warning?.length ?? 0) ||
    messages !== (counts.message?.length ?? 0)
  ) {
    throw new Error('Effect 诊断退出码或计数与明细不符')
  }
  const findings = diagnostics
    .filter((d) => rules.includes(d.name))
    .map((d) => ({ ...d, file: path(d.file) }))
  return {
    version,
    rules,
    coverage,
    findings,
    status: !complete ? 'failed' : findings.length ? 'findings' : 'clean',
    error: complete ? null : 'Effect 4 诊断覆盖不完整，请检查插件配置与受检文件',
  }
}

function diagnoseEffect(project: string) {
  const bin = process.env.EFFECT_TSGO_BIN || 'effect-tsgo'
  const options = {
    encoding: 'utf8' as const,
    env: { ...process.env, GOMAXPROCS: process.env.GOMAXPROCS ?? '2' },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
  }
  const tool = spawnSync(bin, ['--version'], options)
  if (tool.error || tool.status !== 0 || tool.stdout.trim() !== 'tsgo v' + version) {
    throw new Error('请通过 EFFECT_TSGO_BIN 或 PATH 提供可执行的 @effect/tsgo@' + version)
  }
  const tsc = spawnSync(
    process.execPath,
    ['node_modules/typescript/bin/tsc', '--project', project, '--showConfig'],
    options,
  )
  if (tsc.status !== 0) {
    throw new Error('无法读取 tsc --showConfig 文件清单')
  }
  const run = spawnSync(
    bin,
    [
      'diagnostics',
      '--project',
      project,
      '--format',
      'json',
      '--list-files',
      '--lspconfig',
      JSON.stringify(plugin),
    ],
    options,
  )
  if (run.error || (run.status !== 0 && run.status !== 1)) {
    throw new Error(
      'Effect 诊断执行失败，退出状态 ' + (run.error?.message ?? run.signal ?? run.status),
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(run.stdout)
  } catch {
    // 不将工具意外输出中的源码或环境内容带到 JSON 报告。
    throw new Error('Effect 诊断未返回有效 JSON，请确认本地 TypeScript 版本兼容')
  }
  return effectReport(raw, run.status, JSON.parse(tsc.stdout).files, dirname(project))
}

if (import.meta.main) {
  const json = process.argv.includes('--json')
  const started = performance.now()
  const print = (result: object) =>
    console.log(
      JSON.stringify(
        { ...result, durationMs: Math.round(performance.now() - started) },
        null,
        json ? 0 : 2,
      ),
    )
  await runScript(
    trySync(() => {
      parseArgs({ options: { json: { type: 'boolean' } } })
      const report = diagnoseEffect(resolve('tsconfig.json'))
      print(report)
      return report.status === 'failed' ? 2 : report.status === 'findings' ? 1 : 0
    }),
    (error) => {
      print({
        status: 'failed',
        error: errorMessage(error),
        coverage: null,
        findings: [],
        rules,
        version,
      })
      return 2
    },
  )
}
