import {
  type DesiredComments,
  columnKey,
  enumKey,
  formatCommentKey,
  parseCommentKey,
  tableKey,
} from './collect.ts'
import { type ActualComments } from './introspect.ts'

export class MissingCommentTargetError extends Error {}

export type CommentTargetKind = 'table' | 'column' | 'enum'
export type CommentChangeAction = 'add' | 'update' | 'remove'

export interface CommentChange {
  readonly kind: CommentTargetKind
  readonly action: CommentChangeAction
  readonly schema: string
  readonly objectName: string
  readonly columnName?: string
  readonly current: string | null
  readonly desired: string | null
}

export interface DiffCommentsOptions {
  /** 是否清理受管表上已被代码移除的残留列注释，默认 `false` */
  readonly prune?: boolean
}

const KIND_ORDER: Readonly<Record<CommentTargetKind, number>> = {
  enum: 0,
  table: 1,
  column: 2,
}

/**
 * 计算期望注释与数据库实际 `pg_description` 之间的最小增量 Diff，结果按确定性顺序排列。
 */
export function diffComments(
  desired: DesiredComments,
  actual: ActualComments,
  options?: DiffCommentsOptions,
): readonly CommentChange[] {
  const changes: CommentChange[] = []
  const prune = options?.prune ?? false

  for (const entry of desired.enums.values()) {
    const key = enumKey(entry.schema, entry.enumName)
    if (!actual.enums.has(key)) {
      throw new MissingCommentTargetError(
        `数据库缺少受管枚举：${formatCommentKey([entry.schema, entry.enumName])}`,
      )
    }
    const current = actual.enums.get(key) ?? null
    if (current !== entry.comment) {
      changes.push({
        kind: 'enum',
        action: current === null ? 'add' : 'update',
        schema: entry.schema,
        objectName: entry.enumName,
        current,
        desired: entry.comment,
      })
    }
  }

  for (const entry of desired.tables.values()) {
    const key = tableKey(entry.schema, entry.tableName)
    if (!actual.tables.has(key)) {
      throw new MissingCommentTargetError(
        `数据库缺少受管表：${formatCommentKey([entry.schema, entry.tableName])}`,
      )
    }
    if (entry.comment === undefined) {
      continue
    }
    const current = actual.tables.get(key) ?? null
    if (current !== entry.comment) {
      changes.push({
        kind: 'table',
        action: current === null ? 'add' : 'update',
        schema: entry.schema,
        objectName: entry.tableName,
        current,
        desired: entry.comment,
      })
    }
  }

  for (const entry of desired.columns.values()) {
    const key = columnKey(entry.schema, entry.tableName, entry.columnName)
    if (!actual.columns.has(key)) {
      throw new MissingCommentTargetError(
        `数据库缺少受管列：${formatCommentKey([entry.schema, entry.tableName, entry.columnName])}`,
      )
    }
    const current = actual.columns.get(key) ?? null
    if (current !== entry.comment) {
      changes.push({
        kind: 'column',
        action: current === null ? 'add' : 'update',
        schema: entry.schema,
        objectName: entry.tableName,
        columnName: entry.columnName,
        current,
        desired: entry.comment,
      })
    }
  }

  if (prune) {
    for (const [cKey, current] of actual.columns.entries()) {
      if (current === null || desired.columns.has(cKey)) {
        continue
      }
      // 键为 JSON 元组，必须解码而不能按 `.` 切分：`"status.old"` 这类标识符会让切分误命中外层列。
      const parts = parseCommentKey(cKey)
      if (parts === undefined || parts.length !== 3) {
        continue
      }
      const [schema, objectName, columnName] = parts
      if (!schema || !objectName || !columnName) {
        continue
      }
      if (!desired.tables.has(tableKey(schema, objectName))) {
        continue
      }
      changes.push({
        kind: 'column',
        action: 'remove',
        schema,
        objectName,
        columnName,
        current,
        desired: null,
      })
    }
  }

  return changes.toSorted((a, b) => {
    if (a.schema !== b.schema) {
      return a.schema.localeCompare(b.schema)
    }
    if (a.kind !== b.kind) {
      return KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    }
    if (a.objectName !== b.objectName) {
      return a.objectName.localeCompare(b.objectName)
    }
    return (a.columnName ?? '').localeCompare(b.columnName ?? '')
  })
}
