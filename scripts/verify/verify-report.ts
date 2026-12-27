import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import process from 'node:process'

import { testEnvPrefixes } from '../dev/test-env.ts'

type CacheSummary = { hits: number; total: number } | null

interface Suite {
  name: string
  status: string
  assertionResults: { status: string }[]
}

// 仅保留复跑所需的路径和计数，断言、异常和子进程日志可能含业务值。
export function readUnitSummary(file: string) {
  if (!existsSync(file)) {
    return null
  }
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const suites: Suite[] = data.testResults
  const paths = (matches: (suite: Suite) => boolean) =>
    suites.filter(matches).map((suite) => relative(process.cwd(), suite.name).replaceAll('\\', '/'))
  const skippedFiles = paths((suite) =>
    suite.assertionResults.some((test) => test.status === 'pending' || test.status === 'skipped'),
  )
  const todoFiles = paths((suite) => suite.assertionResults.some((test) => test.status === 'todo'))
  // 仅提示测试文件实际引用的变量名，无法从进程环境判断 Vitest 加载后的跳过原因。
  const environmentHints = skippedFiles.flatMap((file) => {
    if (isAbsolute(file) || file.startsWith('../') || !existsSync(file)) {
      return []
    }
    const references = readFileSync(file, 'utf8')
      .match(/\b[A-Z][A-Z_0-9]+\b/g)
      ?.filter((name) => testEnvPrefixes.some((prefix) => name.startsWith(prefix)))
    return references?.length ? [{ file, variables: [...new Set(references)].sort() }] : []
  })
  return {
    files: suites.length,
    passed: data.numPassedTests as number,
    failed: data.numFailedTests as number,
    skipped: data.numPendingTests as number,
    todo: (data.numTodoTests ?? 0) as number,
    failedFiles: paths(
      (suite) =>
        suite.status === 'failed' ||
        suite.assertionResults.some((test) => test.status === 'failed'),
    ),
    skippedFiles,
    todoFiles,
    environmentHints,
  }
}

// 只读本次静态检查的末尾摘要。全局 --last-details 可能已经被并行运行覆盖。
export async function runCheck(args: string[], json: boolean) {
  const capture = json && args[0] === 'check:static'
  const started = performance.now()
  const child = spawn('pnpm', args, {
    stdio: ['inherit', capture ? 'pipe' : json ? 2 : 1, capture ? 'pipe' : 2],
  })
  let cache: CacheSummary = null
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) {
      continue
    }
    let tail = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      process.stderr.write(chunk)
      tail = (tail + chunk).slice(-2048)
      const match = /vp run: (\d+)\/(\d+) cache hit/.exec(tail)
      if (match) {
        cache = { hits: Number(match[1]), total: Number(match[2]) }
      }
    })
  }
  return new Promise<{
    exitCode: number | null
    signal: string | null
    durationMs: number
    cache: CacheSummary
  }>((done) => {
    child.on('error', (error) => console.error(error.message))
    child.on('close', (exitCode, signal) =>
      done({ exitCode, signal, durationMs: Math.round(performance.now() - started), cache }),
    )
  })
}
