import {
  columnVisibilityFeature,
  createExpandedRowModel,
  createSortedRowModel,
  rowExpandingFeature,
  rowSortingFeature,
  tableFeatures,
  type CellContext,
  type CellData,
  type ColumnDef,
  type Row,
  type RowData,
  type Table,
} from '@tanstack/react-table'

/** 管理台表格共用的列元信息：承载对齐（text-start/center/end）与最小宽度（min-w-*）。 */
export interface AdminColumnMeta {
  className?: string
  tdClassName?: string
  thClassName?: string
}

/**
 * 管理台表格特性集合：核心行模型始终可用，额外启用展开（部门树）与排序（表头排序）。
 * `columnMeta` 是仅类型插槽，用它取代 v8 的全局 `declare module` 声明合并。
 */
export const adminTableFeatures = tableFeatures({
  columnVisibilityFeature,
  rowExpandingFeature,
  rowSortingFeature,
  expandedRowModel: createExpandedRowModel(),
  sortedRowModel: createSortedRowModel(),
  columnMeta: {} as AdminColumnMeta,
})

export type AdminColumnDef<TData extends RowData, TValue extends CellData = CellData> = ColumnDef<
  typeof adminTableFeatures,
  TData,
  TValue
>

export type AdminTable<TData extends RowData> = Table<typeof adminTableFeatures, TData>

export type AdminRow<TData extends RowData> = Row<typeof adminTableFeatures, TData>

export type AdminCellContext<
  TData extends RowData,
  TValue extends CellData = CellData,
> = CellContext<typeof adminTableFeatures, TData, TValue>

export { flexRender, useTable } from '@tanstack/react-table'
