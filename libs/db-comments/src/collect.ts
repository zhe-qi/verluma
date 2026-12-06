import { type CommentDescriptor } from './define.ts'

export interface DesiredTableEntry {
  readonly schema: string
  readonly tableName: string
  readonly comment?: string
}

export interface DesiredColumnEntry {
  readonly schema: string
  readonly tableName: string
  readonly columnName: string
  readonly comment: string
}

export interface DesiredEnumEntry {
  readonly schema: string
  readonly enumName: string
  readonly comment: string
}

export interface DesiredComments {
  readonly schemas: readonly string[]
  readonly tables: ReadonlyMap<string, DesiredTableEntry>
  readonly columns: ReadonlyMap<string, DesiredColumnEntry>
  readonly enums: ReadonlyMap<string, DesiredEnumEntry>
}

/**
 * 注释对象键编码：统一用 JSON 数组字面量，保证可逆且不受标识符内部的 `.`、引号干扰。
 * 早期 `${schema}.${table}.${column}` 拼接会在 `"status.old"` 这类标识符上切错列，导致误删注释。
 */
export function tableKey(schema: string, tableName: string): string {
  return JSON.stringify([schema, tableName])
}

export function columnKey(schema: string, tableName: string, columnName: string): string {
  return JSON.stringify([schema, tableName, columnName])
}

export function enumKey(schema: string, enumName: string): string {
  return JSON.stringify([schema, enumName])
}

/** 解码 `tableKey` / `columnKey` / `enumKey` 生成的键；非法键返回 `undefined`，由调用方跳过。 */
export function parseCommentKey(key: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed) || parsed.length < 2) {
      return undefined
    }
    const parts = parsed.filter((part): part is string => typeof part === 'string')
    return parts.length === parsed.length ? parts : undefined
  } catch {
    return undefined
  }
}

/** 将解码后的键还原为人类可读的点号形式，仅供诊断消息使用（不参与 Map 查找）。 */
export function formatCommentKey(parts: readonly string[]): string {
  return parts.join('.')
}

/**
 * 汇总并去重表/列/枚举注释声明；若同一对象存在冲突定义则快速失败，避免静默覆盖。
 */
export function collectComments(descriptors: readonly CommentDescriptor[]): DesiredComments {
  const schemas = new Set<string>()
  const tables = new Map<string, DesiredTableEntry>()
  const columns = new Map<string, DesiredColumnEntry>()
  const enums = new Map<string, DesiredEnumEntry>()

  for (const descriptor of descriptors) {
    schemas.add(descriptor.schema)

    if (descriptor.kind === 'enum') {
      const key = enumKey(descriptor.schema, descriptor.enumName)
      const label = formatCommentKey([descriptor.schema, descriptor.enumName])
      const normalized = descriptor.comment.trim()
      if (normalized.length === 0) {
        throw new Error(`枚举 "${label}" 的注释不能为空字符串（PG 会视为空并破坏幂等）`)
      }
      const existing = enums.get(key)
      if (existing && existing.comment !== normalized) {
        throw new Error(`枚举 "${label}" 存在冲突的注释声明`)
      }
      enums.set(key, {
        schema: descriptor.schema,
        enumName: descriptor.enumName,
        comment: normalized,
      })
      continue
    }

    const tKey = tableKey(descriptor.schema, descriptor.tableName)
    const tableLabel = formatCommentKey([descriptor.schema, descriptor.tableName])
    const normalizedTableComment = descriptor.comment?.trim()
    if (normalizedTableComment !== undefined && normalizedTableComment.length === 0) {
      throw new Error(`表 "${tableLabel}" 的注释不能为空字符串（PG 会视为空并破坏幂等）`)
    }
    const existingTable = tables.get(tKey)
    if (
      existingTable?.comment !== undefined &&
      normalizedTableComment !== undefined &&
      existingTable.comment !== normalizedTableComment
    ) {
      throw new Error(`表 "${tableLabel}" 存在冲突的注释声明`)
    }
    tables.set(tKey, {
      schema: descriptor.schema,
      tableName: descriptor.tableName,
      ...(normalizedTableComment !== undefined
        ? { comment: normalizedTableComment }
        : existingTable?.comment !== undefined
          ? { comment: existingTable.comment }
          : {}),
    })

    for (const [columnName, rawComment] of Object.entries(descriptor.columns)) {
      const normalizedColComment = rawComment.trim()
      const columnLabel = formatCommentKey([descriptor.schema, descriptor.tableName, columnName])
      if (normalizedColComment.length === 0) {
        throw new Error(`列 "${columnLabel}" 的注释不能为空字符串（PG 会视为空并破坏幂等）`)
      }
      const cKey = columnKey(descriptor.schema, descriptor.tableName, columnName)
      const existingCol = columns.get(cKey)
      if (existingCol && existingCol.comment !== normalizedColComment) {
        throw new Error(`列 "${columnLabel}" 存在冲突的注释声明`)
      }
      columns.set(cKey, {
        schema: descriptor.schema,
        tableName: descriptor.tableName,
        columnName,
        comment: normalizedColComment,
      })
    }
  }

  return {
    schemas: [...schemas].toSorted(),
    tables,
    columns,
    enums,
  }
}
