import { Buffer } from 'node:buffer'

import { loadModule, parseSync, type RawStmt } from 'libpg-query'

// libpg-query 为纯 WASM 解析器，parseSync 前必须先完成一次异步装载；Node 26 ESM 原生支持顶层 await。
await loadModule()

const DRIZZLE_BREAKPOINT = '--> statement-breakpoint'

const ASCII_SPACE = 0x20
const ASCII_TAB = 0x09
const ASCII_CR = 0x0d
const ASCII_LF = 0x0a
const ASCII_SEMICOLON = 0x3b

function isAsciiWhitespace(byte: number | undefined): boolean {
  return byte === ASCII_SPACE || byte === ASCII_TAB || byte === ASCII_CR || byte === ASCII_LF
}

/**
 * 从语句核心结束位置向后跳过空白与空语句分号，返回包含终止分号的边界（不含后续注释）。
 * `stmt_len` 不含末尾分号，因此这里精确补上分号，避免把下一条语句的注释误挂到当前语句。
 */
function findStatementEnd(bytes: Buffer, from: number): number {
  let index = from
  for (;;) {
    while (index < bytes.length && isAsciiWhitespace(bytes[index])) {
      index += 1
    }
    if (bytes[index] === ASCII_SEMICOLON) {
      index += 1
      continue
    }
    return index
  }
}

function hasExecutableStatement(sqlText: string): boolean {
  return (parseSync(sqlText).stmts ?? []).length > 0
}

/**
 * 将迁移 SQL 切分为单条语句块，并保留每条语句前紧邻的注释。
 * - 存在 Drizzle `--> statement-breakpoint` 时按标记切分；
 * - 否则用 PostgreSQL 18 真实语法树中每个 `RawStmt` 的 `stmt_location` / `stmt_len` 精准切分，
 *   彻底替代手写词法扫描器（自动正确处理字符串、双引号标识符、嵌套块注释与 `$tag$...$tag$`）。
 */
export function splitSqlStatements(sqlText: string): readonly string[] {
  if (sqlText.includes(DRIZZLE_BREAKPOINT)) {
    return sqlText
      .split(DRIZZLE_BREAKPOINT)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && hasExecutableStatement(part))
  }

  const statements = parseSync(sqlText).stmts ?? []
  // libpg-query 返回的 stmt_location / stmt_len 是 UTF-8 字节偏移，必须按字节切片以兼容中文注释。
  const bytes = Buffer.from(sqlText, 'utf8')
  const chunks: string[] = []
  let cursor = 0

  for (const raw of statements) {
    if (raw.stmt === undefined) {
      continue
    }
    const location = raw.stmt_location ?? 0
    const contentEnd = raw.stmt_len === undefined ? bytes.length : location + raw.stmt_len
    const nextCursor = findStatementEnd(bytes, contentEnd)
    // 语句块保留前导注释但不含终止分号，与迁移执行器逐条发送的既有语义一致。
    const chunk = bytes.subarray(cursor, contentEnd).toString('utf8').trim()
    if (chunk.length > 0) {
      chunks.push(chunk)
    }
    cursor = nextCursor
  }

  return chunks
}

/** 解析单条语句块为 PostgreSQL 18 真实 AST，供 DDL 门禁做节点级精确判定。 */
export function parseSqlStatements(sqlText: string): readonly RawStmt[] {
  return parseSync(sqlText).stmts ?? []
}
