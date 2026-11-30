import { type CommentChange } from './diff.ts'
import { type SqlQueryExecutor } from './introspect.ts'

export function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

export function quoteLiteral(value: string | null): string {
  if (value === null) {
    return 'NULL'
  }
  const escaped = value.replaceAll("'", "''")
  // 显式转义反斜杠，使导出的 SQL 在不同会话设置下都保留注释原文。
  if (escaped.includes('\\')) {
    return `E'${escaped.replaceAll('\\', '\\\\')}'`
  }
  return `'${escaped}'`
}

/**
 * 将单条注释变更渲染为标准 PostgreSQL `COMMENT ON` 语句。
 */
export function renderCommentStatement(change: CommentChange): string {
  const literal = quoteLiteral(change.desired)
  const schema = quoteIdent(change.schema)
  const objectName = quoteIdent(change.objectName)

  if (change.kind === 'enum') {
    return `COMMENT ON TYPE ${schema}.${objectName} IS ${literal};`
  }

  if (change.kind === 'table') {
    return `COMMENT ON TABLE ${schema}.${objectName} IS ${literal};`
  }

  const columnName = quoteIdent(change.columnName ?? '')
  return `COMMENT ON COLUMN ${schema}.${objectName}.${columnName} IS ${literal};`
}

/**
 * 将一组增量注释变更渲染为可直接执行或落盘的 SQL 脚本。
 */
export function renderCommentSql(changes: readonly CommentChange[]): string {
  if (changes.length === 0) {
    return '-- 数据库注释已是最新，无需同步。\n'
  }
  return `${changes.map(renderCommentStatement).join('\n')}\n`
}

/**
 * 在目标 PostgreSQL 数据库上顺序执行增量 `COMMENT ON` 同步，返回实际执行的语句条数。
 */
export async function applyCommentChanges(
  executor: SqlQueryExecutor,
  changes: readonly CommentChange[],
): Promise<number> {
  if (changes.length === 0) {
    return 0
  }
  // 事务包裹 + 短 lock_timeout，避免并发 DDL 阻塞且防止中途失败留下半更新状态
  await executor.query('BEGIN')
  try {
    await executor.query("SET LOCAL lock_timeout = '5s'")
    for (const change of changes) {
      // oxlint-disable-next-line no-await-in-loop
      await executor.query(renderCommentStatement(change))
    }
    await executor.query('COMMIT')
    return changes.length
  } catch (error) {
    // oxlint-disable-next-line verluma/no-empty-catch -- 回滚失败时仍需向调用方报告原始注释同步错误。
    await executor.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}
