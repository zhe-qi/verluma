import { getTableColumns } from 'drizzle-orm'
import { getTableConfig, type PgEnum, type PgTable } from 'drizzle-orm/pg-core'

export interface TableCommentDescriptor {
  readonly kind: 'table'
  readonly schema: string
  readonly tableName: string
  readonly comment?: string
  /** 键为 PostgreSQL 物理列名，值为对应的简体中文注释 */
  readonly columns: Readonly<Record<string, string>>
}

export interface EnumCommentDescriptor {
  readonly kind: 'enum'
  readonly schema: string
  readonly enumName: string
  readonly comment: string
}

export type CommentDescriptor = TableCommentDescriptor | EnumCommentDescriptor

export interface TableCommentSpec<TTable extends PgTable> {
  readonly table?: string
  readonly columns?: Partial<Record<keyof TTable['_']['columns'] & string, string>>
}

export interface CommentedFieldSchema {
  readonly meta?: () => { readonly description?: string } | undefined
}

export interface CommentedObjectSchema {
  readonly shape: Record<string, CommentedFieldSchema>
}

export interface ExtractSchemaCommentsOptions<TKey extends string = string> {
  readonly omit?: readonly TKey[]
}

/**
 * 从单个 Zod v4 Schema（字段或枚举均可）的 `.meta({ description })` 中提取非空中文注释。
 * 描述缺失或为空白时 fail-fast，避免把空注释静默同步进 PostgreSQL。
 */
export function extractSchemaComment(schema: CommentedFieldSchema): string {
  const description = schema.meta?.()?.description
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new Error('无法从 Schema 的 .meta({ description }) 提取非空中文注释')
  }
  return description
}

/**
 * 从 Zod v4 对象 Schema 的 `.meta({ description })` 中提取字段级中文注释映射，
 * 供 `describeTable` 的 `columns` 直接展开复用，避免契约与数据库注释重复维护两遍。
 */
export function extractSchemaComments<TSchema extends CommentedObjectSchema>(
  schema: TSchema,
  options?: ExtractSchemaCommentsOptions<keyof TSchema['shape'] & string>,
): Partial<Record<keyof TSchema['shape'] & string, string>> {
  const omitSet = options?.omit ? new Set<string>(options.omit) : undefined
  const comments: Partial<Record<string, string>> = {}
  for (const [key, field] of Object.entries(schema.shape)) {
    if (omitSet?.has(key)) {
      continue
    }
    const description = field.meta?.()?.description
    if (typeof description === 'string' && description.length > 0) {
      comments[key] = description
    }
  }
  return comments
}

/**
 * 零 AST 声明表与列注释：通过 Drizzle Table 运行时元数据直接映射属性名到物理列名，
 * 字段重命名或删除时由 TypeScript 编译器即时报错，杜绝脆弱的 JSDoc AST 解析。
 */
export function describeTable<TTable extends PgTable>(
  table: TTable,
  spec: TableCommentSpec<TTable>,
): TableCommentDescriptor {
  const config = getTableConfig(table)
  const tableColumns = getTableColumns(table)
  const schema = config.schema ?? 'public'
  const mappedColumns: Record<string, string> = {}

  if (spec.columns) {
    for (const [propKey, comment] of Object.entries(spec.columns)) {
      if (comment === undefined) {
        continue
      }
      const col = tableColumns[propKey]
      if (!col) {
        throw new Error(`表 "${schema}.${config.name}" 不存在列属性 "${propKey}"，无法绑定注释`)
      }
      mappedColumns[col.name] = comment
    }
  }

  return {
    kind: 'table',
    schema,
    tableName: config.name,
    ...(spec.table !== undefined ? { comment: spec.table } : {}),
    columns: mappedColumns,
  }
}

/**
 * 零 AST 声明 PostgreSQL 枚举类型注释。
 */
export function describeEnum<TValues extends [string, ...string[]]>(
  pgEnum: PgEnum<TValues>,
  comment: string,
): EnumCommentDescriptor {
  return {
    kind: 'enum',
    schema: pgEnum.schema ?? 'public',
    enumName: pgEnum.enumName,
    comment,
  }
}
