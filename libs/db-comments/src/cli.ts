import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import postgres from 'postgres'

import { collectComments } from './collect.ts'
import { type CommentDescriptor } from './define.ts'
import { diffComments, MissingCommentTargetError, type CommentChange } from './diff.ts'
import { formatCommentDiff } from './format.ts'
import {
  createPostgresExecutor,
  introspectPgComments,
  type SqlQueryExecutor,
} from './introspect.ts'
import { applyCommentChanges, renderCommentSql } from './sql.ts'

export type CliCommand = 'check' | 'diff' | 'apply' | 'emit'

export interface RunCommentsCommandOptions {
  readonly command: CliCommand
  readonly descriptors: readonly CommentDescriptor[]
  readonly executor: SqlQueryExecutor
  readonly prune?: boolean
  readonly outPath?: string
  readonly write?: (text: string) => void
}

/**
 * 可编程执行 `check` / `diff` / `apply` / `emit` 四条命令的核心入口（供 CLI 与 PGlite 集成测试共用）。
 */
export async function runCommentsCommand(
  options: RunCommentsCommandOptions,
): Promise<{ readonly exitCode: number; readonly changeCount: number; readonly sql?: string }> {
  const write =
    options.write ??
    ((text: string) => {
      process.stdout.write(`${text}\n`)
    })

  const desired = collectComments(options.descriptors)
  const actual = await introspectPgComments(options.executor, desired.schemas)
  let changes: readonly CommentChange[]
  try {
    changes = diffComments(desired, actual, { prune: options.prune })
  } catch (error) {
    if (options.command === 'check' && error instanceof MissingCommentTargetError) {
      write(error.message)
      return { exitCode: 1, changeCount: 0 }
    }
    throw error
  }

  if (options.command === 'check') {
    write(formatCommentDiff(changes))
    if (changes.length > 0) {
      write('✗ 注释一致性检查未通过，请执行 apply 同步。')
      return { exitCode: 1, changeCount: changes.length }
    }
    return { exitCode: 0, changeCount: 0 }
  }

  if (options.command === 'diff') {
    write(formatCommentDiff(changes))
    return { exitCode: 0, changeCount: changes.length }
  }

  if (options.command === 'emit') {
    const sqlText = renderCommentSql(changes)
    if (options.outPath) {
      await writeFile(options.outPath, sqlText, 'utf8')
      write(`✓ 已输出 ${changes.length} 条 COMMENT ON 语句至 ${options.outPath}`)
    } else {
      write(sqlText.trimEnd())
    }
    return { exitCode: 0, changeCount: changes.length, sql: sqlText }
  }

  const applied = await applyCommentChanges(options.executor, changes)
  write(
    applied === 0 ? '✓ 数据库注释已是最新，无需同步。' : `✓ 已增量同步 ${applied} 条数据库注释。`,
  )
  return { exitCode: 0, changeCount: applied }
}

function parseCliArgs(argv: readonly string[]): {
  readonly command: CliCommand
  readonly modulePath: string
  readonly url?: string
  readonly outPath?: string
  readonly prune: boolean
} {
  const command = argv[0]
  if (command !== 'check' && command !== 'diff' && command !== 'apply' && command !== 'emit') {
    throw new Error(
      '用法：verluma-db-comments <check|diff|apply|emit> --module <路径> [--url <连接串>] [--out <文件>] [--prune]',
    )
  }

  const { values } = parseArgs({
    args: argv.slice(1),
    strict: false,
    options: {
      module: { type: 'string' },
      url: { type: 'string' },
      out: { type: 'string' },
      prune: { type: 'boolean' },
    },
  })
  const modulePath = values.module
  if (typeof modulePath !== 'string' || !modulePath) {
    throw new Error('请通过 --module 指定导出注释描述数组的 TS/JS 模块路径')
  }

  return {
    command,
    modulePath,
    url:
      typeof values.url === 'string'
        ? values.url
        : (process.env.DATABASE_MIGRATE_URL ?? process.env.DATABASE_URL),
    outPath: typeof values.out === 'string' ? values.out : undefined,
    prune: values.prune === true,
  }
}

async function runFromCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  if (!args.url) {
    throw new Error('缺少数据库连接串：请传入 --url 或配置 DATABASE_MIGRATE_URL')
  }

  const imported = (await import(pathToFileURL(resolve(args.modulePath)).href)) as {
    readonly default?: readonly CommentDescriptor[]
    readonly commentDescriptors?: readonly CommentDescriptor[]
  }
  const descriptors = imported.commentDescriptors ?? imported.default
  if (!Array.isArray(descriptors)) {
    throw new Error('目标模块必须默认导出或命名导出 commentDescriptors: CommentDescriptor[]')
  }

  const sql = postgres(args.url, { max: 1 })
  try {
    const result = await runCommentsCommand({
      command: args.command,
      descriptors,
      executor: createPostgresExecutor(sql),
      prune: args.prune,
      outPath: args.outPath,
    })
    process.exitCode = result.exitCode
  } finally {
    await sql.end()
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  runFromCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`✗ ${message}\n`)
    process.exitCode = 1
  })
}
