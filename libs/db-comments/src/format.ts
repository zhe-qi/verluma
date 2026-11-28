import { type CommentChange } from './diff.ts'

function formatTarget(change: CommentChange): string {
  if (change.kind === 'column') {
    return `列 ${change.schema}.${change.objectName}.${change.columnName}`
  }
  if (change.kind === 'table') {
    return `表 ${change.schema}.${change.objectName}`
  }
  return `枚举 ${change.schema}.${change.objectName}`
}

/**
 * 将注释差异格式化为统一的简体中文终端输出（遵循 `✓` / `✗` / `▸` 视觉规范）。
 */
export function formatCommentDiff(changes: readonly CommentChange[]): string {
  if (changes.length === 0) {
    return '✓ 数据库注释与代码定义完全一致（0 项差异）。'
  }

  const lines = [`▸ 检测到 ${changes.length} 项数据库注释差异：`]
  for (const change of changes) {
    const badge = change.action === 'add' ? '+' : change.action === 'update' ? '~' : '-'
    const target = formatTarget(change)
    if (change.action === 'add') {
      lines.push(`  ${badge} ${target} => "${change.desired ?? ''}"`)
    } else if (change.action === 'update') {
      lines.push(`  ${badge} ${target}: "${change.current ?? ''}" -> "${change.desired ?? ''}"`)
    } else {
      lines.push(`  ${badge} ${target}: 移除 "${change.current ?? ''}"`)
    }
  }
  return lines.join('\n')
}
