import { ColumnResizer } from '@/components/column-resizer'
import { TableLoadingIndicator, useListLoading } from '@/components/shells/list-page-shell'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useTableActionSeparator } from '@/context/layout-provider'
import { type ListTableDisplay } from '@/hooks/use-list-table'
import { flexRender, type AdminRow, type AdminTable } from '@/lib/table'
import { tableDensityStyles } from '@/lib/table-display'
import { cn } from '@/lib/utils'
import { type RowData } from '@tanstack/react-table'
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import { type ComponentProps } from 'react'

interface DataTableProps<TData extends RowData> {
  readonly table: AdminTable<TData>
  readonly sort?: {
    readonly id?: string
    readonly columns: readonly string[]
    readonly order?: 'asc' | 'desc'
    readonly onChange: (id: string) => void
  }
  readonly display?: Pick<ListTableDisplay, 'density' | 'pinActions'>
  readonly getRowProps?: (row: AdminRow<TData>) => ComponentProps<'tr'> & {
    readonly 'data-state'?: 'selected'
  }
}

// 自动表格布局中，最小宽度由表头和当前行的操作内容撑开。
const actionColumn = 'w-0 text-end'

// 沿用 Ant Design 固定列的单侧内阴影，绘制在操作列与滚动内容的交界处。
const actionColumnScrollShadow = cn(
  'before:pointer-events-none before:absolute before:end-full before:top-0 before:-bottom-px before:w-[30px]',
  'before:shadow-[inset_-10px_0_8px_-8px_var(--tw-shadow-color)] before:shadow-black/15 dark:before:shadow-black/40 rtl:before:shadow-[inset_10px_0_8px_-8px_var(--tw-shadow-color)]',
  'before:opacity-0 before:transition-opacity group-data-[can-scroll-end]/table-scroll:before:opacity-100 motion-reduce:before:transition-none',
)

/**
 * 列表表格统一渲染器：从列定义 `meta` 读取对齐与样式覆盖，落实表格内容规范：
 * - 名称、编码、描述等文本列左对齐，方便纵向扫读；
 * - 数字与金额列右对齐，并配合 `tabular-nums` 对齐数位；
 * - 枚举、状态徽标与时间列居中，固定长度内容不随表格拉伸；
 * - 操作列右对齐，开启固定时吸附在横向滚动区域的末端；
 * - 复选框等单值选择列居中；
 * - 长文本列用 `max-w-* + truncate`（必要时附 `title`）收口，避免撑破表格。
 */
export function DataTable<TData extends RowData>({
  table,
  sort,
  display,
  getRowProps,
}: DataTableProps<TData>) {
  // TanStack Table 内部状态可变（展开/排序/筛选），但 `table` 实例引用始终不变；
  // React Compiler 会以 `table` 为依赖缓存行模型，导致状态变更后行不刷新，故禁用本组件记忆化。
  'use no memo'
  const list = useListLoading()
  const { isLoading, isCardScroll } = list
  const tableDensity = display?.density ?? list.tableDensity
  const pinActions = display?.pinActions ?? list.pinActions
  const separator = useTableActionSeparator()
  const pinnedActionColumn = cn(
    'sticky end-0 border-s',
    separator === 'border' ? 'border-border' : ['border-transparent', actionColumnScrollShadow],
  )
  const density = tableDensityStyles[tableDensity]
  const rows = table.getRowModel().rows
  const showLoadingStrip = isLoading && rows.length === 0
  const visibleColumns = table.getVisibleLeafColumns()
  const visibleColCount = Math.max(1, visibleColumns.length)
  const hasActionColumn = visibleColumns.some((column) => column.id === 'actions')

  return (
    <Table
      trackScrollEnd={pinActions && hasActionColumn && separator === 'shadow'}
      data-density={tableDensity}
    >
      <TableHeader>
        {table.getHeaderGroups().map((headerGroup) => (
          <TableRow key={headerGroup.id}>
            {headerGroup.headers.map((header) => {
              const meta = header.column.columnDef.meta
              const id = header.column.id
              const label = header.column.columnDef.header
              const resizable = list.sizing?.setColumnWidth
              const width = list.sizing?.columnWidths?.[id]
              const active = sort?.id === id
              const Icon = !active ? ArrowUpDown : sort.order === 'asc' ? ArrowUp : ArrowDown
              return (
                <TableHead
                  key={header.id}
                  style={width ? { width, minWidth: width } : undefined}
                  aria-label={typeof label === 'string' ? label : undefined}
                  aria-sort={
                    active ? (sort.order === 'asc' ? 'ascending' : 'descending') : undefined
                  }
                  className={cn(
                    density.head,
                    meta?.className,
                    meta?.thClassName,
                    header.column.id === 'actions' && [
                      actionColumn,
                      pinActions && [pinnedActionColumn, 'bg-muted z-20'],
                    ],
                  )}
                >
                  {!header.isPlaceholder &&
                    (sort?.columns.includes(id) ? (
                      <button
                        type="button"
                        onClick={() => sort.onChange(id)}
                        className="hover:text-foreground focus-visible:ring-ring inline-flex min-h-7 items-center gap-1 rounded outline-none focus-visible:ring-2"
                      >
                        {flexRender(label, header.getContext())}
                        <Icon
                          aria-hidden
                          className={cn(
                            'size-3.5',
                            active ? 'text-primary' : 'text-muted-foreground/60',
                          )}
                        />
                      </button>
                    ) : (
                      flexRender(label, header.getContext())
                    ))}
                  {resizable &&
                    typeof label === 'string' &&
                    label &&
                    id !== 'actions' &&
                    id !== 'select' &&
                    !header.isPlaceholder && (
                      <ColumnResizer
                        label={label}
                        width={width}
                        onResize={(value) => resizable(id, value)}
                      />
                    )}
                </TableHead>
              )
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {showLoadingStrip ? (
          <TableRow className="border-0 hover:bg-transparent">
            <TableCell colSpan={visibleColCount} className="p-0 align-top">
              <TableLoadingIndicator />
              {!isCardScroll ? <div aria-hidden="true" className="min-h-72" /> : null}
            </TableCell>
          </TableRow>
        ) : (
          rows.map((row) => {
            const { className, ...rowProps } = getRowProps?.(row) ?? {}
            return (
              <TableRow
                key={row.id}
                className={cn('group/data-table-row', className)}
                {...rowProps}
              >
                {row.getVisibleCells().map((cell) => {
                  const meta = cell.column.columnDef.meta
                  return (
                    <TableCell
                      key={cell.id}
                      className={cn(
                        density.cell,
                        meta?.className,
                        meta?.tdClassName,
                        cell.column.id === 'actions' && [
                          actionColumn,
                          pinActions && [
                            pinnedActionColumn,
                            'bg-card z-1 transition-colors',
                            'group-hover/data-table-row:bg-[color-mix(in_oklab,var(--muted)_50%,var(--card))]',
                            'group-has-aria-expanded/data-table-row:bg-[color-mix(in_oklab,var(--muted)_50%,var(--card))]',
                            'group-data-[state=selected]/data-table-row:bg-muted',
                          ],
                        ],
                      )}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  )
                })}
              </TableRow>
            )
          })
        )}
      </TableBody>
    </Table>
  )
}
