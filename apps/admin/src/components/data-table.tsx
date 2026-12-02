import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { flexRender, type AdminTable } from '@/lib/table'
import { cn } from '@/lib/utils'
import { type RowData } from '@tanstack/react-table'

interface DataTableProps<TData extends RowData> {
  readonly table: AdminTable<TData>
}

/**
 * 列表表格统一渲染器：从列定义 `meta` 读取对齐与样式覆盖，落实表格内容规范：
 * - 名称、编码、描述等文本列左对齐，方便纵向扫读；
 * - 数字与金额列右对齐，并配合 `tabular-nums` 对齐数位；
 * - 枚举、状态徽标与时间列居中，固定长度内容不随表格拉伸；
 * - 操作列右对齐，与表头同侧；
 * - 复选框等单值选择列居中；
 * - 长文本列用 `max-w-* + truncate`（必要时附 `title`）收口，避免撑破表格。
 */
export function DataTable<TData extends RowData>({ table }: DataTableProps<TData>) {
  // TanStack Table 内部状态可变（展开/排序/筛选），但 `table` 实例引用始终不变；
  // React Compiler 会以 `table` 为依赖缓存行模型，导致状态变更后行不刷新，故禁用本组件记忆化。
  'use no memo'
  return (
    <Table>
      <TableHeader>
        {table.getHeaderGroups().map((headerGroup) => (
          <TableRow key={headerGroup.id}>
            {headerGroup.headers.map((header) => {
              const meta = header.column.columnDef.meta
              return (
                <TableHead key={header.id} className={cn(meta?.className, meta?.thClassName)}>
                  {header.isPlaceholder
                    ? null
                    : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              )
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {table.getRowModel().rows.map((row) => (
          <TableRow key={row.id}>
            {row.getVisibleCells().map((cell) => {
              const meta = cell.column.columnDef.meta
              return (
                <TableCell key={cell.id} className={cn(meta?.className, meta?.tdClassName)}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </TableCell>
              )
            })}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
