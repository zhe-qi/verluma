import type postgres from 'postgres'

import { columnKey, enumKey, tableKey } from './collect.ts'

/** 统一的只读/写 SQL 执行接口，同时适配 `postgres-js` 与 `PGlite` */
export interface SqlQueryExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly TRow[] }>
}

/** 将 `postgres-js` 实例适配为 `SqlQueryExecutor` */
export function createPostgresExecutor(sql: postgres.Sql): SqlQueryExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params: readonly unknown[] = [],
    ) {
      const rows = await sql.unsafe<TRow[]>(text, [...params] as postgres.ParameterOrJSON<never>[])
      return { rows }
    },
  }
}

export interface ActualComments {
  readonly tables: ReadonlyMap<string, string | null>
  readonly columns: ReadonlyMap<string, string | null>
  readonly enums: ReadonlyMap<string, string | null>
}

interface TableRow extends Record<string, unknown> {
  schema_name: string
  table_name: string
  comment: string | null
}

interface ColumnRow extends Record<string, unknown> {
  schema_name: string
  table_name: string
  column_name: string
  comment: string | null
}

interface EnumRow extends Record<string, unknown> {
  schema_name: string
  enum_name: string
  comment: string | null
}

/**
 * 从 PostgreSQL 系统目录（`pg_description` / `pg_class` / `pg_attribute` / `pg_type`）内省当前数据库中的实际注释状态。
 */
export async function introspectPgComments(
  executor: SqlQueryExecutor,
  schemas: readonly string[] = ['public'],
): Promise<ActualComments> {
  const targetSchemas = schemas.length > 0 ? [...schemas] : ['public']

  const [tableResult, columnResult, enumResult] = await Promise.all([
    executor.query<TableRow>(
      `
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        d.description AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_description d
        ON d.objoid = c.oid AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname = ANY($1::text[])
      ORDER BY n.nspname, c.relname
      `,
      [targetSchemas],
    ),
    executor.query<ColumnRow>(
      `
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        a.attname AS column_name,
        d.description AS comment
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_description d
        ON d.objoid = c.oid AND d.classoid = 'pg_class'::regclass AND d.objsubid = a.attnum
      WHERE c.relkind IN ('r', 'p')
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND n.nspname = ANY($1::text[])
      ORDER BY n.nspname, c.relname, a.attnum
      `,
      [targetSchemas],
    ),
    executor.query<EnumRow>(
      `
      SELECT
        n.nspname AS schema_name,
        t.typname AS enum_name,
        d.description AS comment
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      LEFT JOIN pg_description d
        ON d.objoid = t.oid AND d.classoid = 'pg_type'::regclass AND d.objsubid = 0
      WHERE t.typtype = 'e'
        AND n.nspname = ANY($1::text[])
      ORDER BY n.nspname, t.typname
      `,
      [targetSchemas],
    ),
  ])

  const tables = new Map<string, string | null>()
  for (const row of tableResult.rows) {
    tables.set(tableKey(row.schema_name, row.table_name), row.comment)
  }

  const columns = new Map<string, string | null>()
  for (const row of columnResult.rows) {
    columns.set(columnKey(row.schema_name, row.table_name, row.column_name), row.comment)
  }

  const enums = new Map<string, string | null>()
  for (const row of enumResult.rows) {
    enums.set(enumKey(row.schema_name, row.enum_name), row.comment)
  }

  return { tables, columns, enums }
}
